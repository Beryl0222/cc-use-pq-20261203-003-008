/** 同成员比对材料的版本化制品：封存请求、提交版次与结论，支持复算与跨版本差异。 */
import { list, need, object } from '../grid/mesh.js';
import { fingerprint, parseFile, writeFile } from './files.js';
import { packReview, readReviewRequest, readSubmission, reviewPairing, diffReviews,
  unpackReview, type MemberSubmission, type PairedReview, type PairedReviewRequest }
  from '../sensors/paired.js';
import { members } from '../sensors/uncertainty.js';

export interface ReviewBundle {
  kind: 'winter-paired-review';
  version: number;
  /** 原始请求文档，逐字段封存以便同版复算。 */
  request: unknown;
  /** 每次提交/更正的流水，按到达顺序保留。 */
  submissions: { revision: number; submission: unknown }[];
  head: string;
  digest: string;
  review: PairedReview;
}

function chainHead(request: unknown, submissions: unknown[]) {
  let head = fingerprint(request);
  for (const item of submissions) head = fingerprint({ head, item });
  return head;
}

/** 从原始文档构建请求并执行一次同成员比对；同成员的多份材料先折叠再判定。 */
export function buildReview(requestDoc: unknown, streamDocs: unknown[] = []) {
  const request = readReviewRequest(requestDoc, members);
  const stream = streamDocs.map((submission, i) => ({revision: i + 1, submission: readSubmission(submission)}));
  // 版次回退必须在折叠覆盖旧值之前拦截。
  validateStream(request, stream);
  const submissions = foldSubmissions(stream);
  return { request, submissions, review: reviewPairing(request, submissions) };
}

/** 提交成员键必须已登记；同成员的材料按到达顺序单调，版次回退直接拒绝。 */
export function validateStream(request: PairedReviewRequest,
  stream: { revision: number; submission: MemberSubmission }[]) {
  const registered = new Set(request.members.map(m => m.key));
  const latest = new Map<string, number>();
  for (const { revision, submission } of stream) {
    need(registered.has(submission.key), '提交了未登记成员 ' + submission.key);
    const cellRevisions = [submission.baseline, submission.alternative]
      .flatMap(side => side ? Object.values(side).map(c => c!.revision) : []);
    const cellRevision = cellRevisions.length ? Math.max(...cellRevisions) : revision;
    const prior = latest.get(submission.key);
    need(prior === undefined || cellRevision >= prior, '成员更正版次回退 ' + submission.key);
    latest.set(submission.key, cellRevision);
  }
}

/** 提交成员键必须已登记；同成员的多份材料按 revision 单调，后者更正替换。 */
export function validateSubmissions(request: PairedReviewRequest, submissions: MemberSubmission[]) {
  validateStream(request, submissions.map((submission, i) => ({
    revision: 1 + i,
    submission,
  })));
}

/** 仅保留每个成员每侧每个站的最新版次答案，模拟更正替换。 */
export function foldSubmissions(stream: { revision: number; submission: MemberSubmission }[]): MemberSubmission[] {
  const merged = new Map<string, MemberSubmission>();
  for (const { submission } of [...stream].sort((a, b) => a.revision - b.revision)) {
    const prior = merged.get(submission.key);
    if (!prior) {
      merged.set(submission.key, {
        key: submission.key, controls: submission.controls,
        baseline: { ...(submission.baseline ?? {}) }, alternative: { ...(submission.alternative ?? {}) },
      });
      continue;
    }
    if (submission.controls) prior.controls = submission.controls;
    for (const side of ['baseline', 'alternative'] as const) {
      const incoming = submission[side];
      if (!incoming) continue;
      prior[side] = { ...(prior[side] ?? {}), ...incoming };
    }
  }
  return [...merged.values()];
}

/** 封存一版完整材料；相同材料复算必须得到相同结论。 */
export async function saveReview(path: string, requestDoc: unknown,
  stream: { revision: number; submission: unknown }[]) {
  const submissionDocs = stream.map(x => x.submission);
  const built = buildReview(requestDoc, submissionDocs);
  const head = chainHead(requestDoc, submissionDocs);
  const body = { request: requestDoc, submissions: stream, head, review: built.review };
  const bundle = packReview(body);
  await writeFile(path, bundle);
  return { path, head: bundle.digest, review: built.review };
}

export async function readReviewBundle(path: string): Promise<ReviewBundle> {
  const envelope = unpackReview(await parseFile(path));
  const body = object(envelope.body, ['request', 'submissions', 'head', 'review']);
  const stream = list(body.submissions, '提交流水', 0, 10000, (raw) => {
    const row = object(raw, ['revision', 'submission']);
    return { revision: row.revision as number, submission: row.submission };
  });
  const expectedHead = chainHead(body.request, stream.map(x => x.submission));
  need(expectedHead === body.head, '提交流水与链头指纹不一致');
  const rebuilt = buildReview(body.request, stream.map(x => x.submission));
  need(fingerprint(rebuilt.review) === fingerprint(body.review), '封存结论无法由同版材料复算');
  return { kind: 'winter-paired-review' as const, version: 1, digest: envelope.digest,
    request: body.request, submissions: stream, head: body.head as string, review: rebuilt.review };
}

/** 读取旧版制品并并入新到/更正材料，返回跨版本变化且保留旧结论。 */
export async function updateReview(bundlePath: string, nextStream: { revision: number; submission: unknown }[],
  outputPath = bundlePath) {
  const previous = await readReviewBundle(bundlePath);
  const mergedStream = [...previous.submissions, ...nextStream];
  const requestDoc = previous.request;
  const built = buildReview(requestDoc, mergedStream.map(x => x.submission));
  const change = diffReviews(previous.review, built.review);
  const head = chainHead(requestDoc, mergedStream.map(x => x.submission));
  const bundle = packReview({ request: requestDoc, submissions: mergedStream, head, review: built.review });
  await writeFile(outputPath, bundle);
  return {
    path: outputPath, head: bundle.digest,
    previous: { head: previous.head, confirmed: previous.review.summary.confirmed,
      ruledOut: previous.review.summary.ruledOut, heldShare: previous.review.summary.heldShare },
    change, review: built.review,
  };
}

/** 独立复算：从封存请求与流水重新执行并核对结论。 */
export async function reproduceReview(path: string) {
  const bundle = await readReviewBundle(path);
  const rebuilt = buildReview(bundle.request, bundle.submissions.map(x => x.submission));
  const consistent = fingerprint(rebuilt.review) === fingerprint(bundle.review);
  return { digest: bundle.digest, consistent, summary: rebuilt.review.summary };
}
