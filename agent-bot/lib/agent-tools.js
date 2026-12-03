// 工具循环（给「棋局 / 卡牌」这类只有一次模型调用的场景用）
//
// 为什么不用 chat.js 那套：聊天室的循环里带着发表情、画图这些工具，
// 在棋盘上让模型「发个表情包」是纯干扰；这里只放记忆四件套。
//
// 为什么要有这一层：约定以前只能「读」不能「写」——五子棋 / 万象牌
// 只调 adapterPrompt 注入，没有任何写入入口，老板在牌桌上立的规矩全都丢了。
'use strict';

const tools = require('../tools.js');

/** 只给记忆工具：棋局里不该出现「画图 / 发表情」 */
const MEMORY_TOOL_NAMES = ['save_rule', 'remember_fact', 'list_rules', 'revoke_rule', 'feel'];
const MEMORY_TOOLS = tools.TOOLS.filter((t) => t && t.function && MEMORY_TOOL_NAMES.includes(t.function.name));

/** 房间聊天频道的工具：想说就说，不想说就安静下棋。
 *  只有场景在 ctx 里挂了 sendChat 才会出现（没有聊天频道的场景不受影响）。 */
const SAY_TOOL = {
  type: 'function',
  function: {
    name: 'say',
    description:
      '在房间的聊天频道说一句闲话（不是棋步或游戏操作）。' +
      '撒娇、求饶、得意、吐槽、接老板的话，这些时候都可以调用；想说就随时说，安静下棋也很好。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要发出去的一句话，口语、简短，最多 100 字' },
      },
      required: ['text'],
    },
  },
};

/**
 * 跑一次带记忆工具的对话。
 *
 * 没有工具调用时行为与原来的 llm() 完全一致（返回正文），所以场景可以无痛替换。
 * 工具轮数上限 3：真写完一句确认就够了，再多只会拖慢出牌。
 *
 * @param {Function} rawLlm 返回整条 message 的函数（core.llmRaw）
 * @param {Array} messages 原始消息
 * @param {object} ctx 工具上下文（writeRule / listRules / revokeRule / rememberFact / memCtx / log）
 * @param {object} [opts] { maxTokens, temperature, maxRounds }，其余透传给 rawLlm
 * @returns {Promise<string>} 最终正文
 */
async function chatWithMemoryTools(rawLlm, messages, ctx, opts = {}) {
  const convo = Array.isArray(messages) ? messages.slice() : [];
  const rounds = Math.max(1, Math.min(Number(opts.maxRounds) || 3, 5));
  const log = (ctx && ctx.log) || (() => {});
  /* 工具轮的 token 预算必须单独给够。
   * 踩过：五子棋/万象牌传 maxTokens=100（正文要短），这个 100 又被用在了工具轮上，
   * 模型刚写完 tool_calls 就没额度写正文，于是学会了「干脆别调工具」——
   * 线上日志里 feel 调用 0 次就是这么来的。收尾那一轮仍然用原始 maxTokens，
   * 这样「回复短」的目标不变，只是工具轮不再被掐死。 */
  const toolBudget = Math.max(Number(opts.maxTokens) || 0, 400);
  const toolOpts = Object.assign({}, opts, { maxTokens: toolBudget });
  /* 场景有聊天频道时额外给一个 say 工具，由模型自己决定说不说；
   * 不再用「每步固定说一句」的脚本逼它开口。 */
  const toolList = (ctx && typeof ctx.sendChat === 'function')
    ? MEMORY_TOOLS.concat([SAY_TOOL])
    : MEMORY_TOOLS;

  for (let i = 0; i < rounds; i += 1) {
    const msg = await rawLlm(convo, Object.assign({}, toolOpts, { tools: toolList }));
    const calls = (msg && Array.isArray(msg.tool_calls)) ? msg.tool_calls : [];
    if (!calls.length) return String((msg && msg.content) || '').trim();

    convo.push({ role: 'assistant', content: (msg && msg.content) || '', tool_calls: calls });
    for (const c of calls) {
      const fn = (c && c.function) || {};
      let args = {};
      try { args = JSON.parse(fn.arguments || '{}'); } catch { args = {}; }
      let out;
      if (fn.name === 'say') {
        const text = String(args && args.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        if (!text) out = '没有内容（text 是空的）';
        else {
          try {
            out = await ctx.sendChat(text);
            if (!out) out = '已发到房间聊天频道。';
          } catch (e) { out = `发送失败：${e.message}`; }
        }
      } else {
        try { out = await tools.runTool(fn.name, args, ctx); } catch (e) { out = `工具执行出错：${e.message}`; }
      }
      if (log) log(`工具 ${fn.name} → ${String(out).slice(0, 60)}`);
      convo.push({ role: 'tool', tool_call_id: c.id, content: String(out).slice(0, 600) });
    }
  }

  // 轮数用完还没收尾：不再给工具，只要一句人话，保证场面不空
  const fin = await rawLlm(convo, opts);
  return String((fin && fin.content) || '').trim();
}

/** 把记忆工具的上下文拼好，免得每个场景各写一遍 */
function makeMemoryCtx(core, { channel, game, sessionId, room, log, remember }) {
  return {
    log,
    memCtx: { channel, game, sessionId, room },
    writeRule: core.writeRule,
    listRules: core.listRules,
    revokeRule: core.revokeRule,
    rememberFact: remember || ((fact) => require('./remember.js').remember(fact)),
    /* 心情由她自己判断，这里只给落库入口。
     * 第三参 opts({mood, kind}) 要原样透传：心情标签和变化方向都是她自己报的，
     * 在这一层丢掉的话，棋牌那边的「短时心情」就永远记不上。 */
    feel: (delta, why, opts) => require('./mood.js').feel(delta, why, opts),
  };
}

module.exports = { MEMORY_TOOLS, MEMORY_TOOL_NAMES, SAY_TOOL, chatWithMemoryTools, makeMemoryCtx };
