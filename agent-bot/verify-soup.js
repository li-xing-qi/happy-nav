/**
 * 海龟汤判定语义验收（零依赖、不联网、不碰真实房间数据）
 *
 * 覆盖的是「回答语义」而不是「判得准不准」：
 *   · 常见/罕见这类常识·程度题必须按汤底设定作答，不能答「不重要」
 *   · 「不重要」只留给方向跑偏的无关细节（如内裤颜色）
 *   · 「无法确认」只留给题目和汤底都没涉及、也无法用常识推断的问题
 *   · 提示词里五种判定的定义与判定顺序必须写清楚
 *   · 题库每道题都得有常见程度，保证本地兜底不会退化成「不重要」
 *
 * 跑：node agent-bot/verify-soup.js
 */
'use strict';

const CONTENT = require('../soup-content.js');
const host = require('./scenes/soup-host.js');

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ ${label}${extra ? ` → ${extra}` : ''}`); }
}
function verdict(p, q) {
  return CONTENT.judgeQuestion(p, q).verdict;
}
function note(p, q) {
  return CONTENT.judgeQuestion(p, q).note;
}

const sky = CONTENT.get('open-package');
const tap = CONTENT.get('running-tap');
const bell = CONTENT.get('doorbell');
const dawn = CONTENT.get('dawn-delivery');
const seven = CONTENT.get('seventh-floor');
const seat = CONTENT.get('empty-seat');

console.log('\n[case] 题库与常见程度');
ok(!!sky && !!tap && !!bell && !!dawn, '能取到跳伞 / 水管 / 门铃 / 快递四道题');
const missing = CONTENT.PUZZLES.filter((p) => !CONTENT.FREQUENCY[p.frequency]).map((p) => p.id);
ok(missing.length === 0, '每道题都标了常见程度', missing.join(','));
ok(CONTENT.FREQUENCY[sky.frequency] === '罕见', '跳伞失败是罕见事故', sky.frequency);
ok(CONTENT.FREQUENCY[tap.frequency] === '常见', '冬天滴水防冻是常见做法', tap.frequency);

console.log('\n[case] 常识·程度题：按汤底作答，不能答「不重要」');
ok(verdict(sky, '这个意外常见吗？') === 'no', '罕见题问「常见吗」→ 不是（不常见）');
ok(verdict(sky, '跳伞失败这种事很常见吗？') === 'no', '带上题面关键词问「常见吗」→ 不是');
ok(verdict(sky, '这种事不常见吧？') === 'yes', '罕见题问「不常见吧」→ 是');
ok(verdict(sky, '这种意外罕见吗？') === 'yes', '罕见题问「罕见吗」→ 是');
ok(verdict(sky, '这种情况普遍吗？') === 'no', '「普遍吗」也按频率答 → 不是');
ok(verdict(tap, '冬天水管冻裂这种事常见吗？') === 'yes', '常见题问「常见吗」→ 是');
ok(verdict(tap, '这种事罕见吗？') === 'no', '常见题问「罕见吗」→ 不是');
ok(verdict(bell, '这种门铃常见吗？') === 'no', '少见装置问「常见吗」→ 不是');
ok(verdict(dawn, '这种事常见吗？') === 'yes', '日常事问「常见吗」→ 是');
ok(note(sky, '这个意外常见吗？') === '', '判定的 note 为空，不向玩家泄露汤底');

console.log('\n[case] 「不重要」只用于方向跑偏的无关细节');
ok(verdict(sky, '他穿的是红色内裤吗？') === 'irrelevant', '内裤颜色 → 不重要');
ok(verdict(sky, '他叫什么名字？') === 'irrelevant', '无关姓名 → 不重要');
ok(verdict(sky, '他多大年纪？') === 'irrelevant', '无关年龄 → 不重要');
ok(verdict(seven, '身高重要吗？') !== 'irrelevant', '本题相关细节（身高）不能被当成无关');
ok(['yes', 'partial'].includes(verdict(seven, '身高重要吗？')), '身高是必踩事实 → 是 / 部分');
ok(verdict(seat, '他穿的衣服是谁的？') === 'partial', '外套是本题事实 → 部分，而不是不重要');

console.log('\n[case] 「无法确认」只用于题里没写且无法推断');
ok(verdict(sky, '他有没有孩子？') === 'unknown', '题目没提、无法推断 → 无法确认');
ok(verdict(sky, '他当时心情好吗？') === 'unknown', '无法用常识推断的细节 → 无法确认');
ok(verdict(sky, '') === 'unknown', '空问题 → 无法确认');
ok(verdict(sky, '他叫什么名字？') !== 'unknown', '方向跑偏的细节不会被塞进「无法确认」');

console.log('\n[case] 事实类与否定项仍然照旧');
ok(verdict(sky, '他是跳伞摔死的吗？') === 'yes', '踩中两个事实关键词 → 是');
ok(verdict(sky, '伞包没打开吗？') === 'yes', '踩中伞包 + 没打开 → 是');
ok(verdict(sky, '他是被炸弹炸死的吗？') === 'no', '命中否定项 → 不是');
ok(verdict(sky, '和降落伞有关吗？') === 'yes', '只踩到降落伞也能给「是」');

console.log('\n[case] 每道题的程度题都跟 frequency 一致');
const expect = (p) => (p.frequency === 'common' ? 'yes' : (p.frequency === 'rare' ? 'no' : 'partial'));
const wrong = CONTENT.PUZZLES
  .filter((p) => verdict(p, '这种事常见吗？') !== expect(p))
  .map((p) => `${p.id}:${verdict(p, '这种事常见吗？')}≠${expect(p)}`);
ok(wrong.length === 0, '全部题目的「常见吗」都与常见程度一致', wrong.join(','));

console.log('\n[case] 猜底判定没被改坏');
ok(CONTENT.judgeGuess(sky, sky.solution).verdict === 'correct', '照汤底复述 → 猜对');
ok(CONTENT.judgeGuess(sky, '他是在田野里迷路累死的。').verdict === 'no', '完全猜错 → 还不对');

console.log('\n[case] 鱼主持人的提示词把语义写清楚了');
const prompt = host.__test.verdictPrompt(sky);
ok(host.__test.frequencyLabel(sky) === '罕见', '提示词能拿到本题的常见程度');
ok(/常识参照/.test(prompt) && /【罕见】/.test(prompt), '提示词带「常识参照：【罕见】」');
ok(/这个意外常见吗/.test(prompt) && /→ no（不常见）/.test(prompt), '提示词给了跳伞题的正确示范');
ok(/绝不能用 irrelevant 搪塞/.test(prompt), '明确禁止用「不重要」打发常识题');
ok(/思路跑偏/.test(prompt) && /内裤/.test(prompt), '「不重要」定义为方向跑偏的无关细节');
ok(/题里没写/.test(prompt) && /unknown/.test(prompt), '「无法确认」定义为题里没写');
ok(/yes[\s\S]*no[\s\S]*partial[\s\S]*irrelevant[\s\S]*unknown/.test(prompt), '五种判定都写进提示词');
ok(/yes = 是/.test(prompt) && /no = 不是/.test(prompt), '是与不是的定义都在');
ok(/判定顺序/.test(prompt), '提示词给了判定顺序（先查事实，再按常识推）');

console.log(`\n[verify-soup] 结果：${pass}/${pass + fail} 通过`);
if (fail) { console.log('[verify-soup] 有失败'); process.exit(1); }
console.log('[verify-soup] 全部通过');
