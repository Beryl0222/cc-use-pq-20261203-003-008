/**
 * 同一套气象扰动下的同成员方案比对。
 *
 * 每个登记成员在原方案与临时方案上各算一次，驱动输入中请求声明为共享的部分
 * 必须逐字段一致；成员可以迟报、被更正替换、只交回部分站点，迟报值可给上下界。
 * 结论按成员先做多站点共同条件判定，再按登记权重汇总，证据不足的权重只以
 * 仍可能的比例范围呈现，不摊给已到数据。
 */
import { integer, list, need, number, object, text, total } from '../grid/mesh.js';
import { controls, document, scenario, type Scenario } from '../forecast/input.js';
import { forecast } from '../forecast/run.js';
import { balance } from '../forecast/quality.js';
import type { Controls } from '../physics/phase.js';
import { fingerprint, pack, unpack } from '../storage/files.js';
import type { Member } from './uncertainty.js';

/** 请求可声明为两边共享的驱动输入，未列出的字段允许两方案各自不同。 */
const SHARED_FIELDS = ['grid', 'mass', 'steps', 'stations', 'options'] as const;
type SharedField = typeof SHARED_FIELDS[number];

export interface PairedReviewRequest {
  /** 原方案（基线）完整情景。 */
  baseline: Scenario;
  /** 临时方案完整情景。 */
  alternative: Scenario;
  /** 两边必须一致的驱动字段，由请求指定。 */
  shared: SharedField[];
  /** 登记成员及其原始权重；controls 为该成员的扰动，可被提交覆盖。 */
  members: Member[];
  /** 参与共同条件判定的站点键，缺省取两情景共有站点。 */
  stations: string[];
  /** 原方案侧的判据，如各站结冰量下界。 */
  baselineRule: StationRule[];
  /** 临时方案侧的判据，如各站结冰量上界。 */
  alternativeRule: StationRule[];
  /** 迟报物理量允许的全局或分站点上下界。 */
  bounds: BoundsRule[];
  /** 确认放行所需的登记权重比例。 */
  threshold: number;
}

export interface StationRule { station: string; side: 'baseline' | 'alternative'; op: CompareOp; value: number }
export type CompareOp = '<=' | '>=' | '<' | '>';
export interface BoundsRule { station?: string; side: 'baseline' | 'alternative' | 'both'; lower: number; upper: number }

/** 单站单侧的一份提交：缺测、精确值或带界的迟报。 */
export interface CellReport {
  state: 'missing' | 'value' | 'bounded';
  value: number | null;
  lower: number | null;
  upper: number | null;
  /** true 表示这份答案确实为零，与缺测区分。 */
  exactZero: boolean;
  revision: number;
}

export interface MemberSubmission {
  key: string;
  /** 覆盖登记扰动的成员控制参数，用于按同成员重算。 */
  controls?: Controls;
  baseline?: Partial<Record<string, CellReport>>;
  alternative?: Partial<Record<string, CellReport>>;
}

export type Verdict = 'held' | 'failed' | 'possible';
export type StationOutcome = 'held' | 'failed' | 'indeterminate' | 'unmeasurable';
export type IntervalState = 'true' | 'false' | 'unknown';

const OPS: Record<CompareOp, (v: number, k: number) => boolean> = {
  '<=': (v, k) => v <= k,
  '>=': (v, k) => v >= k,
  '<': (v, k) => v < k,
  '>': (v, k) => v > k,
};

function readOp(raw: unknown): CompareOp {
  need(raw === '<=' || raw === '>=' || raw === '<' || raw === '>', '判据比较符无效');
  return raw;
}

function readShared(raw: unknown): SharedField[] {
  const allowed: readonly string[] = SHARED_FIELDS;
  return list(raw, '共享驱动', 0, SHARED_FIELDS.length, (v): SharedField => {
    need(typeof v === 'string' && allowed.includes(v), '未知共享驱动字段');
    return v as SharedField;
  });
}

function readRule(raw: unknown, label: string): StationRule {
  const d = object(raw, ['station', 'side', 'op', 'value']);
  const side = d.side === 'baseline' || d.side === 'alternative' ? d.side : null;
  need(side !== null, label + '方案侧无效');
  return {
    station: text(d.station, label + '站点'),
    side,
    op: readOp(d.op),
    value: number(d.value, label + '阈值', 0, 1e12),
  };
}

function readBounds(raw: unknown): BoundsRule {
  const d = object(raw, ['side', 'lower', 'upper'], ['station']);
  need(d.side === 'baseline' || d.side === 'alternative' || d.side === 'both', '迟报界的方案侧无效');
  const lower = number(d.lower, '迟报下界', -1e12, 1e12);
  const upper = number(d.upper, '迟报上界', -1e12, 1e12);
  need(upper >= lower, '迟报上界不得小于下界');
  return { station: d.station === undefined ? undefined : text(d.station, '迟报界站点'), side: d.side, lower, upper };
}

/** 解析一份同成员比对请求，scenario 复用既有预报输入口径。 */
export function readReviewRequest(raw: unknown, membersOf: (raw: unknown) => Member[]): PairedReviewRequest {
  const d = object(raw, ['baseline', 'alternative', 'members'],
    ['shared', 'stations', 'baselineRule', 'alternativeRule', 'bounds', 'threshold']);
  const baseline = scenario(d.baseline);
  const alternative = scenario(d.alternative);
  const shared: SharedField[] = d.shared === undefined
    ? ['grid', 'mass', 'steps', 'stations']
    : readShared(d.shared);
  const memberList = membersOf(d.members);
  const stationKeys = new Set([...baseline.stations.map(s => s.key), ...alternative.stations.map(s => s.key)]);
  const stations = d.stations === undefined
    ? baseline.stations.filter(s => alternative.stations.some(q => q.key === s.key)).map(s => s.key)
    : list(d.stations, '共同条件站点', 1, stationKeys.size, v => {
      const key = text(v, '共同条件站点');
      need(stationKeys.has(key), '站点未在任一方案登记 ' + key);
      return key;
    });
  need(new Set(stations).size === stations.length, '共同条件站点重复');
  const baselineRule = d.baselineRule === undefined ? []
    : list(d.baselineRule, '原方案判据', 1, 60, (v) => readRule(v, '原方案判据'));
  const alternativeRule = d.alternativeRule === undefined ? []
    : list(d.alternativeRule, '临时方案判据', 1, 60, (v) => readRule(v, '临时方案判据'));
  for (const rule of [...baselineRule, ...alternativeRule]) need(stations.includes(rule.station), '判据站点不在共同条件内');
  const bounds = d.bounds === undefined ? [] : list(d.bounds, '迟报上下界', 0, 120, readBounds);
  const threshold = number(d.threshold ?? 0.5, '放行阈值', 0, 1);
  return { baseline, alternative, shared, members: memberList, stations, baselineRule, alternativeRule, bounds, threshold };
}

/** 核对请求声明的共享驱动在两方案间逐字段一致；改动共享字段直接拒绝。 */
export function checkShared(request: PairedReviewRequest) {
  const a = document(request.baseline);
  const b = document(request.alternative);
  const changed: string[] = [];
  for (const field of request.shared) {
    if (fingerprint(a[field]) !== fingerprint(b[field])) changed.push(field);
  }
  return { ok: changed.length === 0, changed };
}

/** 解析成员提交，revision 单调，后到的同 revision 更正替换先前答案。 */
export function readSubmission(raw: unknown): MemberSubmission {
  const d = object(raw, ['key'], ['controls', 'baseline', 'alternative']);
  const key = text(d.key, '成员编号');
  const readCell = (v: unknown): CellReport => {
    const cell = object(v, ['state'], ['value', 'lower', 'upper', 'exactZero', 'revision']);
    const revision = integer(cell.revision ?? 1, '更正版次', 1, 10000);
    const exactZero = cell.exactZero === true;
    if (cell.state === 'missing') {
      need(cell.value === undefined && cell.lower === undefined && cell.upper === undefined, '缺测不能带数值');
      return { state: 'missing', value: null, lower: null, upper: null, exactZero: false, revision };
    }
    if (cell.state === 'value') {
      const value = number(cell.value!, '成员答案', 0, 1e12);
      return { state: 'value', value, lower: null, upper: null, exactZero: exactZero || value === 0, revision };
    }
    need(cell.state === 'bounded', '成员答案状态无效');
    const lower = number(cell.lower!, '迟报下界', -1e12, 1e12);
    const upper = number(cell.upper!, '迟报上界', -1e12, 1e12);
    need(upper >= lower, '迟报区间倒置');
    return { state: 'bounded', value: null, lower, upper, exactZero: false, revision };
  };
  const readSide = (v: unknown) => {
    need(typeof v === 'object' && v !== null && !Array.isArray(v), '成员侧提交应为对象');
    const doc = v as Record<string, unknown>;
    const out: Partial<Record<string, CellReport>> = {};
    for (const [station, cell] of Object.entries(doc)) out[text(station, '站点键')] = readCell(cell);
    return out;
  };
  return {
    key,
    controls: d.controls === undefined ? undefined : controls(d.controls),
    baseline: d.baseline === undefined ? undefined : readSide(d.baseline),
    alternative: d.alternative === undefined ? undefined : readSide(d.alternative),
  };
}

/** 站点在某方案侧是否两方案都无法测得（网格支持不足）。 */
function supportOf(task: Scenario, station: string) {
  const index = task.stations.findIndex(s => s.key === station);
  if (index < 0) return false;
  const region = task.stations[index].region;
  let seen = 0;
  for (const { intersection } of task.mesh.overlap(region)) seen += intersection;
  const area = (region.x1 - region.x0) * (region.y1 - region.y0);
  return Math.min(1, seen / area) >= task.stations[index].minimum - 1e-14;
}

/** 连续闭区间内判据是否恒真、恒假或仍未知。 */
export function evaluateInterval(op: CompareOp, bound: number, lower: number, upper: number): IntervalState {
  need(upper >= lower, '区间上下界倒置');
  // 单调比较：检查区间两端即可覆盖整个连续区间。
  const always = OPS[op](lower, bound) && OPS[op](upper, bound);
  if (always) return 'true';
  const never = !OPS[op](lower, bound) && !OPS[op](upper, bound);
  if (never) return 'false';
  return 'unknown';
}

function boundsFor(request: PairedReviewRequest, station: string, side: 'baseline' | 'alternative') {
  const hit = request.bounds.filter(b => (b.side === side || b.side === 'both')
    && (b.station === undefined || b.station === station));
  if (!hit.length) return null;
  return hit.reduce((acc, b) => ({ lower: Math.max(acc.lower, b.lower), upper: Math.min(acc.upper, b.upper) }),
    { lower: -Infinity, upper: Infinity });
}

interface CellEvidence {
  state: StationOutcome;
  interval: { lower: number; upper: number } | null;
  exactZero: boolean;
  source: 'submitted' | 'computed' | 'bounded' | 'missing' | 'unsupported';
  revision: number | null;
}

function evaluateCell(request: PairedReviewRequest, member: Member, submission: MemberSubmission | undefined,
  station: string, side: 'baseline' | 'alternative', rules: StationRule[]): CellEvidence {
  const task = side === 'baseline' ? request.baseline : request.alternative;
  const supported = supportOf(task, station);
  const submitted = submission?.[side]?.[station];
  // 两方案都测不到的站单列，不与缺测、真零混淆。
  if (!supported && !submitted) {
    return { state: 'indeterminate', interval: null, exactZero: false, source: 'unsupported', revision: null };
  }
  if (submitted) {
    if (submitted.state === 'value') {
      const ok = rules.every(r => OPS[r.op](submitted.value!, r.value));
      return {
        state: ok ? 'held' : 'failed', interval: { lower: submitted.value!, upper: submitted.value! },
        exactZero: submitted.exactZero, source: 'submitted', revision: submitted.revision,
      };
    }
    if (submitted.state === 'bounded') {
      const states = rules.map(r => evaluateInterval(r.op, r.value, submitted.lower!, submitted.upper!));
      return {
        state: states.every(s => s === 'true') ? 'held' : states.some(s => s === 'false') ? 'failed' : 'indeterminate',
        interval: { lower: submitted.lower!, upper: submitted.upper! }, exactZero: false,
        source: 'bounded', revision: submitted.revision,
      };
    }
    // 显式声明迟报（missing）：保留缺口，只能用请求给定的物理量上下界判定。
    const declared = boundsFor(request, station, side);
    if (declared && Number.isFinite(declared.lower) && Number.isFinite(declared.upper)) {
      const states = rules.map(r => evaluateInterval(r.op, r.value, declared.lower, declared.upper));
      return {
        state: states.every(s => s === 'true') ? 'held' : states.some(s => s === 'false') ? 'failed' : 'indeterminate',
        interval: { lower: declared.lower, upper: declared.upper }, exactZero: false,
        source: 'bounded', revision: submitted.revision,
      };
    }
    return { state: 'indeterminate', interval: null, exactZero: false, source: 'missing',
      revision: submitted.revision };
  }
  // 该站该侧完全没有提交：若可重算，则用同成员控制参数直接算（迟报前的临时补位）。
  if (supported) {
    const controls = submission?.controls ?? member.controls;
    const run = forecast({ ...task, options: { ...task.options, gradient: false }, controls });
    need(balance(run).valid, '成员重算物质量不能核对 ' + member.key);
    const reading = run.match.readings.find(r => r.key === station);
    if (reading && reading.prediction !== null) {
      const ok = rules.every(r => OPS[r.op](reading.prediction!, r.value));
      return {
        state: ok ? 'held' : 'failed', interval: { lower: reading.prediction, upper: reading.prediction },
        exactZero: reading.prediction === 0, source: 'computed', revision: null,
      };
    }
  }
  // 迟报且无值：套用请求给的物理量上下界，仍可判定恒真/恒假。
  const bound = boundsFor(request, station, side);
  if (bound && Number.isFinite(bound.lower) && Number.isFinite(bound.upper)) {
    const states = rules.map(r => evaluateInterval(r.op, r.value, bound.lower, bound.upper));
    return {
      state: states.every(s => s === 'true') ? 'held' : states.some(s => s === 'false') ? 'failed' : 'indeterminate',
      interval: { lower: bound.lower, upper: bound.upper }, exactZero: false, source: 'bounded', revision: null,
    };
  }
  return { state: 'indeterminate', interval: null, exactZero: false, source: 'missing', revision: null };
}

export interface MemberJointResult {
  key: string;
  weight: number;
  verdict: Verdict;
  /** 每个站的两侧证据与共同条件中的作用。 */
  stations: { key: string; baseline: CellEvidence; alternative: CellEvidence; outcome: StationOutcome }[];
  reasons: string[];
}

/** 先在同一成员上求多站点共同条件，任一站确证不成立即整成员不成立。 */
export function judgeMember(request: PairedReviewRequest, member: Member, submission?: MemberSubmission): MemberJointResult {
  const rows = request.stations.map(key => {
    const baseline = evaluateCell(request, member, submission, key, 'baseline',
      request.baselineRule.filter(r => r.station === key));
    const alternative = evaluateCell(request, member, submission, key, 'alternative',
      request.alternativeRule.filter(r => r.station === key));
    let outcome: StationOutcome;
    const bothUnmeasurable = baseline.source === 'unsupported' && alternative.source === 'unsupported';
    if (bothUnmeasurable) outcome = 'unmeasurable';
    else if (baseline.state === 'failed' || alternative.state === 'failed') outcome = 'failed';
    else if (baseline.state === 'held' && alternative.state === 'held') outcome = 'held';
    else outcome = 'indeterminate';
    return { key, baseline, alternative, outcome };
  });
  const reasons: string[] = [];
  let verdict: Verdict;
  if (rows.some(r => r.outcome === 'failed')) {
    verdict = 'failed';
    for (const r of rows.filter(r => r.outcome === 'failed')) {
      reasons.push(`${r.key}:${r.baseline.state === 'failed' ? '原方案判据不成立' : '临时方案判据不成立'}`);
    }
  } else if (rows.every(r => r.outcome === 'held')) {
    verdict = 'held';
  } else {
    verdict = 'possible';
    for (const r of rows.filter(r => r.outcome !== 'held')) {
      reasons.push(r.outcome === 'unmeasurable' ? `${r.key}:两方案均测不到` : `${r.key}:证据不足`);
    }
  }
  return { key: member.key, weight: member.weight, verdict, stations: rows, reasons };
}

export interface ReviewSummary {
  registeredWeight: number;
  heldWeight: number;
  failedWeight: number;
  /** 证据不足的分量以仍可能达成的比例范围呈现，不摊给已到数据。 */
  possibleLower: number;
  possibleUpper: number;
  heldShare: number;
  possibleShareRange: [number, number];
  confirmed: boolean;
  ruledOut: boolean;
}

export interface PairedReview {
  requestFingerprint: string;
  shared: { ok: boolean; changed: string[] };
  threshold: number;
  members: MemberJointResult[];
  summary: ReviewSummary;
}

/** 按登记权重汇总成员级共同条件结论。 */
export function reviewPairing(request: PairedReviewRequest, submissions: MemberSubmission[] = []): PairedReview {
  const shared = checkShared(request);
  need(shared.ok, '临时方案改动了本应共享的驱动: ' + shared.changed.join(','));
  const byKey = new Map(submissions.map(s => [s.key, s]));
  for (const s of submissions) need(request.members.some(m => m.key === s.key), '提交了未登记成员 ' + s.key);
  const results = request.members.map(m => judgeMember(request, m, byKey.get(m.key)));
  const registered = total(request.members.map(m => m.weight));
  need(registered > 0, '登记权重之和须为正');
  const held = total(results.filter(r => r.verdict === 'held').map(r => r.weight));
  const failed = total(results.filter(r => r.verdict === 'failed').map(r => r.weight));
  const possibleMembers = results.filter(r => r.verdict === 'possible');
  const possibleWeight = total(possibleMembers.map(r => r.weight));
  const summary: ReviewSummary = {
    registeredWeight: registered,
    heldWeight: held,
    failedWeight: failed,
    possibleLower: 0,
    possibleUpper: possibleWeight,
    heldShare: held / registered,
    possibleShareRange: [0, possibleWeight / registered],
    // 放行：已确证达成的权重本身过阈值；绝不用别的成员同站值凑。
    confirmed: held / registered >= request.threshold,
    // 最好情况下（全部证据不足成员最终都达成）仍过不了阈值，则可确证不成立。
    ruledOut: (held + possibleWeight) / registered < request.threshold,
  };
  return {
    requestFingerprint: fingerprint({ baseline: document(request.baseline), alternative: document(request.alternative),
      shared: request.shared, stations: request.stations, threshold: request.threshold,
      baselineRule: request.baselineRule, alternativeRule: request.alternativeRule, bounds: request.bounds,
      members: request.members.map(m => ({ key: m.key, weight: m.weight })) }),
    shared, threshold: request.threshold, members: results, summary,
  };
}

/** 两版材料之间跨过放行阈值时，找出改变判断的成员和站点，保留旧结论。 */
export function diffReviews(previous: PairedReview, next: PairedReview) {
  need(previous.requestFingerprint === next.requestFingerprint, '两版审查不是同一份请求材料');
  const oldByKey = new Map(previous.members.map(m => [m.key, m]));
  const changedMembers: { key: string; from: Verdict; to: Verdict; stations: string[] }[] = [];
  for (const now of next.members) {
    const before = oldByKey.get(now.key);
    if (!before || before.verdict === now.verdict) continue;
    const beforeStations = new Map(before.stations.map(s => [s.key, s.outcome]));
    const stations = now.stations.filter(s => beforeStations.get(s.key) !== s.outcome).map(s => s.key);
    changedMembers.push({ key: now.key, from: before.verdict, to: now.verdict, stations });
  }
  return {
    sameRequest: previous.requestFingerprint === next.requestFingerprint,
    previous: { confirmed: previous.summary.confirmed, ruledOut: previous.summary.ruledOut,
      heldShare: previous.summary.heldShare, possibleShareRange: previous.summary.possibleShareRange },
    current: { confirmed: next.summary.confirmed, ruledOut: next.summary.ruledOut,
      heldShare: next.summary.heldShare, possibleShareRange: next.summary.possibleShareRange },
    thresholdCrossed: previous.summary.confirmed !== next.summary.confirmed
      || previous.summary.ruledOut !== next.summary.ruledOut,
    changedMembers,
  };
}

const ARTIFACT_KIND = 'winter-paired-review';

/** 同一版材料封存：请求、提交版次与结论均可复算。 */
export function packReview(body: unknown) {
  return pack(ARTIFACT_KIND, body);
}
export function unpackReview(raw: unknown) {
  return unpack(raw, ARTIFACT_KIND);
}
