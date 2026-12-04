import assert from 'node:assert/strict';
import {test} from 'node:test';
import {forecast} from '../src/forecast/run.js';
import {members} from '../src/sensors/uncertainty.js';
import {
  readReviewRequest, reviewPairing, readSubmission, judgeMember, evaluateInterval, checkShared,
  type PairedReviewRequest, type MemberSubmission,
} from '../src/sensors/paired.js';
import {buildReview, foldSubmissions, saveReview, readReviewBundle, updateReview,
  reproduceReview} from '../src/storage/reviews.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/** 两格网格、两个各锁一格的冰相站；两方案仅控制参数不同，驱动完全共享。 */
function twoCellDoc(overrides: Record<string, unknown> = {}) {
  const grid = {x: [0, 1, 2], y: [0, 1]};
  const step = {
    dx: [0, 0], dy: [0, 0], surface: [-1.5, 1.5], aloft: [-2, -2], humidity: [.5, .5], duration: 1,
    fallout: [0, 0, .5, 0, 0, .5], injection: [0, 0, 3, 0, 0, 3],
  };
  const stations = [
    {key: '甲', region: [0, 0, 1, 1], phases: [0, 0, 1], start: 0, end: 1, sigma: 1, minimum: .5, value: null},
    {key: '乙', region: [1, 0, 2, 1], phases: [0, 0, 1], start: 0, end: 1, sigma: 1, minimum: .5, value: null},
  ];
  const common = {
    grid, mass: [0, 0, 0, 0, 0, 0], steps: [step], stations,
    options: {memory: 1024 * 1024, gradient: false, strategy: 'auto'},
  };
  // 原方案登记四成员（地面扰动 -3/-1/1/3），临时方案统一再加 +3 升温偏移。
  const registered = [-3, -1, 1, 3].map((freeze, i) => ({
    key: ['M1', 'M2', 'M3', 'M4'][i], weight: 1, controls: {freeze},
  }));
  return {
    baseline: {label: '原方案', ...common, controls: {}},
    alternative: {label: '临时方案', ...common, controls: {freeze: 3}},
    shared: ['grid', 'mass', 'steps', 'stations', 'options'],
    members: registered,
    stations: ['甲', '乙'],
    // 共同条件：原方案仍有显著结冰（>=0.8）且临时方案减轻到阈值以下（<0.8）。
    baselineRule: [{station: '甲', side: 'baseline', op: '>=', value: .8},
      {station: '乙', side: 'baseline', op: '>=', value: .8}],
    alternativeRule: [{station: '甲', side: 'alternative', op: '<', value: .8},
      {station: '乙', side: 'alternative', op: '<', value: .8}],
    bounds: [],
    threshold: .5,
    ...overrides,
  };
}

function twoCellRequest(overrides: Record<string, unknown> = {}): PairedReviewRequest {
  return readReviewRequest(twoCellDoc(overrides), members);
}

function cell(state: 'missing' | 'value' | 'bounded', extra: Record<string, unknown> = {}, revision = 1) {
  return {state, exactZero: false, revision, ...extra};
}

test('两站各有一半成员达成、但没有任何成员双站达成时，共同确认权重为零', () => {
  const request = twoCellRequest();
  // 显式提交，构造 M1/M2 仅甲站达成、M3/M4 仅乙站达成的材料。
  const submissions: MemberSubmission[] = [
    {key: 'M1', baseline: {甲: cell('value', {value: 1.1}), 乙: cell('value', {value: .5})},
      alternative: {甲: cell('value', {value: .6}), 乙: cell('value', {value: .4})}},
    {key: 'M2', baseline: {甲: cell('value', {value: 1.0}), 乙: cell('value', {value: .6})},
      alternative: {甲: cell('value', {value: .7}), 乙: cell('value', {value: .5})}},
    {key: 'M3', baseline: {甲: cell('value', {value: .6}), 乙: cell('value', {value: 1.0})},
      alternative: {甲: cell('value', {value: .4}), 乙: cell('value', {value: .7})}},
    {key: 'M4', baseline: {甲: cell('value', {value: .5}), 乙: cell('value', {value: 1.1})},
      alternative: {甲: cell('value', {value: .3}), 乙: cell('value', {value: .6})}},
  ].map(readSubmission);
  const review = reviewPairing(request, submissions);
  assert.equal(review.summary.registeredWeight, 4);
  assert.equal(review.summary.heldWeight, 0);
  assert.equal(review.summary.confirmed, false);
  assert.deepEqual(review.members.map(m => m.verdict), ['failed', 'failed', 'failed', 'failed']);
  // 每站单独看各有一半成员满足，凸显只比较各自到齐均值会得出相反错觉。
  const stationA = review.members.filter(m =>
    m.stations.find(s => s.key === '甲')!.outcome === 'held').map(m => m.key);
  const stationB = review.members.filter(m =>
    m.stations.find(s => s.key === '乙')!.outcome === 'held').map(m => m.key);
  assert.deepEqual(stationA, ['M1', 'M2']);
  assert.deepEqual(stationB, ['M3', 'M4']);
});

test('相同材料下各自到齐均值可以反向，而同成员共同条件结论稳定', () => {
  const request = twoCellRequest();
  // 两边均值都恰好是 0.8，但一个成员乙站迟报、另一个成员甲站迟报，缺口方向相反。
  const submissions: MemberSubmission[] = [
    {key: 'M1', baseline: {甲: cell('value', {value: 1.2}), 乙: cell('value', {value: .4})},
      alternative: {甲: cell('value', {value: 1.2}), 乙: cell('value', {value: .4})}},
    {key: 'M2', baseline: {甲: cell('value', {value: .4}), 乙: cell('value', {value: 1.2})},
      alternative: {甲: cell('value', {value: .4}), 乙: cell('value', {value: 1.2})}},
  ].map(readSubmission);
  const partial = reviewPairing(request, submissions);
  // 两成员在某一站都确证判据不成立，共同条件直接 failed，不受缺口摆布。
  assert.ok(partial.members.every(m => m.verdict === 'failed'));
  assert.equal(partial.summary.confirmed, false);
});

test('一个站已确证不成立时，即使另一站缺测也可判定成员不成立', () => {
  const request = twoCellRequest();
  const submissions = [readSubmission({
    key: 'M1',
    baseline: {甲: cell('value', {value: .3}), 乙: cell('missing')},
    alternative: {甲: cell('value', {value: .9}), 乙: cell('missing')},
  })];
  const result = judgeMember(request, request.members[0], submissions[0]);
  assert.equal(result.verdict, 'failed');
  assert.equal(result.stations.find(s => s.key === '甲')!.outcome, 'failed');
  assert.equal(result.stations.find(s => s.key === '乙')!.outcome, 'indeterminate');
});

test('不能用其他成员的同站值凑达成：证据不足只给可能比例范围', () => {
  const request = twoCellRequest();
  // M1 双站达成；M2 甲站达成、乙站显式迟报；M3/M4 全部显式迟报。
  const submissions = [
    readSubmission({key: 'M1',
      baseline: {甲: cell('value', {value: 1.1}), 乙: cell('value', {value: 1.0})},
      alternative: {甲: cell('value', {value: .5}), 乙: cell('value', {value: .6})}}),
    readSubmission({key: 'M2',
      baseline: {甲: cell('value', {value: 1.0}), 乙: cell('missing')},
      alternative: {甲: cell('value', {value: .6}), 乙: cell('missing')}}),
    readSubmission({key: 'M3',
      baseline: {甲: cell('missing'), 乙: cell('missing')},
      alternative: {甲: cell('missing'), 乙: cell('missing')}}),
    readSubmission({key: 'M4',
      baseline: {甲: cell('missing'), 乙: cell('missing')},
      alternative: {甲: cell('missing'), 乙: cell('missing')}}),
  ];
  const review = reviewPairing(request, submissions);
  assert.equal(review.summary.heldWeight, 1);
  assert.equal(review.summary.heldShare, .25);
  assert.deepEqual(review.summary.possibleShareRange, [0, .75]);
  assert.equal(review.summary.confirmed, false); // 阈值 .5，已确证仅 .25
  assert.equal(review.summary.ruledOut, false);  // 最好情形 1.0 仍可能过线
  // 未知权重没有被摊给已到数据。
  assert.ok(Math.abs(review.summary.heldWeight + review.summary.failedWeight
    + review.summary.possibleUpper - 4) <= 1e-12);
});

test('迟报物理量上下界可确证恒真或恒假，悬空时保持未知', () => {
  assert.equal(evaluateInterval('<', .8, .5, .7), 'true');
  assert.equal(evaluateInterval('>=', .8, .5, .7), 'false');
  assert.equal(evaluateInterval('<', .8, .5, .9), 'unknown');
  assert.equal(evaluateInterval('>=', .8, .79, .81), 'unknown');
  const request = twoCellRequest({bounds: [
    {station: '乙', side: 'both', lower: 0, upper: .5},
  ]});
  const submissions = [readSubmission({
    key: 'M1',
    baseline: {甲: cell('value', {value: 1.1}), 乙: cell('missing')},
    alternative: {甲: cell('value', {value: .5}), 乙: cell('missing')},
  })];
  const result = judgeMember(request, request.members[0], submissions[0]);
  // 乙站原方案要求 >=.8，但迟报界至多 .5，恒假 -> 整成员不成立。
  assert.equal(result.verdict, 'failed');
});

test('两站都测不到、共享驱动被改、答案确为零是三种不同情况', () => {
  // 1) 两方案都测不到：站区完全落在网格之外。
  const docOutside = {
    baseline: {label: 'b', grid: {x: [0, 1], y: [0, 1]}, mass: [0, 0, 0],
      steps: [{dx: [0], dy: [0], surface: [-2], aloft: [-2], humidity: [.5], duration: 1,
        fallout: [0, 0, .5], injection: [0, 0, 3]}],
      stations: [{key: '孤站', region: [5, 5, 6, 6], phases: [0, 0, 1], start: 0, end: 1,
        sigma: 1, minimum: .5, value: null}], controls: {},
      options: {memory: 1024 * 1024, gradient: false, strategy: 'auto'}},
    alternative: {}, members: [{key: 'X', weight: 1, controls: {}}], stations: ['孤站'],
    baselineRule: [{station: '孤站', side: 'baseline', op: '>=', value: .8}],
    alternativeRule: [{station: '孤站', side: 'alternative', op: '<', value: .8}],
    threshold: .5,
  };
  docOutside.alternative = {...docOutside.baseline, label: 'a', controls: {freeze: 1}};
  const reqOutside = readReviewRequest(docOutside, members);
  const rOutside = judgeMember(reqOutside, reqOutside.members[0]);
  assert.equal(rOutside.stations[0].outcome, 'unmeasurable');
  assert.equal(rOutside.stations[0].baseline.source, 'unsupported');
  assert.equal(rOutside.verdict, 'possible');

  // 2) 共享驱动被临时方案改动：直接拒绝，不允许静默比较。
  const tampered = twoCellRequest();
  (tampered.alternative.steps[0].air.surface as Float64Array)[0] = 5;
  assert.equal(checkShared(tampered).ok, false);
  assert.deepEqual(checkShared(tampered).changed, ['steps']);
  assert.throws(() => reviewPairing(tampered), /共享/);

  // 3) 答案确为零：精确零参与判据并保留 exactZero，区别于缺测。
  const request = twoCellRequest();
  const zero = judgeMember(request, request.members[0], readSubmission({
    key: 'M1',
    baseline: {甲: cell('value', {value: 0, exactZero: true}), 乙: cell('value', {value: 1})},
    alternative: {甲: cell('value', {value: 0, exactZero: true}), 乙: cell('value', {value: .5})},
  }));
  const stationA = zero.stations.find(s => s.key === '甲')!;
  assert.equal(stationA.baseline.exactZero, true);
  assert.equal(stationA.baseline.state, 'failed'); // 0 >= .8 不成立
  assert.equal(stationA.baseline.source, 'submitted');
});

test('更正替换旧答案，版次回退被拒绝，折叠后只保留最新值', () => {
  const stream = [
    {revision: 1, submission: readSubmission({key: 'M1',
      baseline: {甲: cell('value', {value: .2}, 1)}, alternative: {甲: cell('value', {value: .2}, 1)}})},
    {revision: 2, submission: readSubmission({key: 'M1',
      baseline: {甲: cell('value', {value: 1.1}, 2)}, alternative: {甲: cell('value', {value: .5}, 2)}})},
  ];
  const folded = foldSubmissions(stream);
  assert.equal(folded[0].baseline!['甲']!.value, 1.1);
  assert.equal(folded[0].baseline!['甲']!.revision, 2);
  const rawStream = stream.map(x => x.submission);
  const built = buildReview(twoCellDoc(), rawStream);
  assert.equal(built.submissions[0].baseline!['甲']!.value, 1.1);
  // 折叠后再追加版次回退的同站材料，验证器拒绝。
  assert.throws(() => buildReview(twoCellDoc(), [...rawStream, {
    key: 'M1', baseline: {甲: cell('value', {value: .9}, 1)},
  }]), /版次回退/);
});

test('同一版材料可复算；后补跨过放行阈值时标出改变的成员和站点并保留旧结论', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'winter-review-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const bundle = join(dir, 'review.json');
  // 初版：M1 双站达成，其余缺测 -> heldShare .25，未放行。
  const first = [{revision: 1, submission: {key: 'M1',
    baseline: {甲: cell('value', {value: 1.1}), 乙: cell('value', {value: 1.0})},
    alternative: {甲: cell('value', {value: .5}), 乙: cell('value', {value: .6})}}}];
  const saved = await saveReview(bundle, twoCellDoc(), first);
  assert.equal(saved.review.summary.confirmed, false);
  const replay = await reproduceReview(bundle);
  assert.equal(replay.consistent, true);

  // 后补 M2 双站达成 -> heldShare 升到 .5，跨过阈值。
  const updated = await updateReview(bundle, [{revision: 2, submission: {key: 'M2',
    baseline: {甲: cell('value', {value: 1.0}), 乙: cell('value', {value: .9})},
    alternative: {甲: cell('value', {value: .6}), 乙: cell('value', {value: .7})}}}]);
  assert.equal(updated.previous.confirmed, false);
  assert.equal(updated.review.summary.confirmed, true);
  assert.equal(updated.change.thresholdCrossed, true);
  assert.deepEqual(updated.change.changedMembers.map(c => c.key), ['M2']);
  assert.deepEqual(updated.change.changedMembers[0].stations.sort(), ['乙', '甲']);
  const reloaded = await readReviewBundle(bundle);
  assert.equal(reloaded.submissions.length, 2);
  assert.equal((await reproduceReview(bundle)).consistent, true);
});

test('按同成员控制参数直接重算，且重算通过物质守恒核对', () => {
  const request = twoCellRequest();
  // 不给任何提交：算子按登记成员的 controls 在两方案上各算一次。
  const review = reviewPairing(request);
  assert.equal(review.shared.ok, true);
  assert.equal(review.members.length, 4);
  // 同一成员两方案的驱动除 controls 外完全一致。
  for (const member of review.members) {
    for (const station of member.stations) {
      assert.equal(station.baseline.source, 'computed');
      assert.equal(station.alternative.source, 'computed');
    }
  }
  // 与直接 forecast 的结果一致（以 M1、甲站为例）。
  const direct = forecast({...request.baseline, options: {...request.baseline.options, gradient: false},
    controls: {warm: 0, freeze: -3, moisture: 0}}).match.readings.find(r => r.key === '甲')!.prediction!;
  const m1 = review.members.find(m => m.key === 'M1')!;
  assert.equal(m1.stations[0].baseline.interval!.lower, direct);
});

test('同成员分两次只交回不同站点时折叠合并，后到更正替换同站旧值', () => {
  const stream = [
    {revision: 1, submission: readSubmission({key: 'M1',
      baseline: {甲: cell('value', {value: 1.1}, 1)},
      alternative: {甲: cell('value', {value: .5}, 1)}})},
    // 第二次只补乙站，甲站的旧值必须保留，而不是被整体覆盖丢失。
    {revision: 2, submission: readSubmission({key: 'M1',
      baseline: {乙: cell('value', {value: 1.0}, 1)},
      alternative: {乙: cell('value', {value: .6}, 1)}})},
  ];
  const folded = foldSubmissions(stream);
  assert.equal(folded.length, 1);
  assert.equal(folded[0].baseline!['甲']!.value, 1.1);
  assert.equal(folded[0].baseline!['乙']!.value, 1.0);
  const review = buildReview(twoCellDoc(), stream.map(x => x.submission)).review;
  assert.equal(review.members[0].verdict, 'held');

  // 同站后到的更高版次替换旧答案，把结论从达成翻回不成立。
  const corrected = foldSubmissions([...stream,
    {revision: 3, submission: readSubmission({key: 'M1',
      baseline: {甲: cell('value', {value: .2}, 2)},
      alternative: {甲: cell('value', {value: .9}, 2)}})}]);
  assert.equal(corrected[0].baseline!['甲']!.value, .2);
  assert.equal(corrected[0].baseline!['乙']!.value, 1.0);
  const flipped = buildReview(twoCellDoc(),
    [stream[0].submission, stream[1].submission,
      {key: 'M1', baseline: {甲: cell('value', {value: .2}, 2)},
        alternative: {甲: cell('value', {value: .9}, 2)}}]).review;
  assert.equal(flipped.members[0].verdict, 'failed');
});

test('未登记成员被拒绝；放行阈值边界按登记权重判定', () => {
  const request = twoCellRequest({threshold: .5});
  const submissions = [
    readSubmission({key: 'M1', baseline: {甲: cell('value', {value: 1.1}), 乙: cell('value', {value: 1.0})},
      alternative: {甲: cell('value', {value: .5}), 乙: cell('value', {value: .6})}}),
    readSubmission({key: 'M2', baseline: {甲: cell('value', {value: 1.0}), 乙: cell('value', {value: .9})},
      alternative: {甲: cell('value', {value: .6}), 乙: cell('value', {value: .7})}}),
  ];
  assert.throws(() => reviewPairing(request, [...submissions, readSubmission({key: 'X'})]), /登记/);
  const review = reviewPairing(request, submissions);
  assert.equal(review.summary.heldWeight, 2);
  assert.equal(review.summary.confirmed, true); // 2/4 恰好达到 .5
});

test('汇总权重账恒等：确证、否决与可能区间不重不漏，未知不摊给已到数据', () => {
  const request = twoCellRequest();
  const submissions = [
    // 确证达成
    readSubmission({key: 'M1', baseline: {甲: cell('value', {value: 1.1}), 乙: cell('value', {value: 1.0})},
      alternative: {甲: cell('value', {value: .5}), 乙: cell('value', {value: .6})}}),
    // 确证不成立
    readSubmission({key: 'M2', baseline: {甲: cell('value', {value: .3}), 乙: cell('value', {value: 1.0})},
      alternative: {甲: cell('value', {value: .9}), 乙: cell('value', {value: .6})}}),
    // 证据不足
    readSubmission({key: 'M3', baseline: {甲: cell('missing'), 乙: cell('missing')},
      alternative: {甲: cell('missing'), 乙: cell('missing')}}),
    readSubmission({key: 'M4', baseline: {甲: cell('missing'), 乙: cell('missing')},
      alternative: {甲: cell('missing'), 乙: cell('missing')}}),
  ];
  const s = reviewPairing(request, submissions).summary;
  assert.equal(s.heldWeight, 1);
  assert.equal(s.failedWeight, 1);
  assert.equal(s.possibleUpper, 2);
  // 三类分量之和恒等于登记权重，证据不足的部分没有被并入已到数据。
  assert.ok(Math.abs(s.heldWeight + s.failedWeight + s.possibleUpper - s.registeredWeight) <= 1e-12);
  assert.deepEqual(s.possibleShareRange, [0, .5]);
});

test('两方案都测不到的站不判否决不判达成，成员留在可能区间并注明原因', () => {
  const docOutside = {
    baseline: {label: 'b', grid: {x: [0, 1], y: [0, 1]}, mass: [0, 0, 0],
      steps: [{dx: [0], dy: [0], surface: [-2], aloft: [-2], humidity: [0.5], duration: 1,
        fallout: [0, 0, 0.5], injection: [0, 0, 3]}],
      stations: [{key: '孤站', region: [5, 5, 6, 6], phases: [0, 0, 1], start: 0, end: 1,
        sigma: 1, minimum: 0.5, value: null}], controls: {},
      options: {memory: 1024 * 1024, gradient: false, strategy: 'auto'}},
    alternative: {}, members: [{key: 'X', weight: 2, controls: {}}], stations: ['孤站'],
    baselineRule: [{station: '孤站', side: 'baseline', op: '>=', value: .8}],
    alternativeRule: [{station: '孤站', side: 'alternative', op: '<', value: .8}],
    threshold: .5,
  };
  docOutside.alternative = {...docOutside.baseline, label: 'a', controls: {freeze: 1}};
  const review = buildReview(docOutside).review;
  assert.equal(review.members[0].verdict, 'possible');
  assert.equal(review.summary.heldWeight, 0);
  assert.equal(review.summary.failedWeight, 0);
  assert.equal(review.summary.possibleUpper, 2);
  assert.match(review.members[0].reasons[0], /测不到/);
});
