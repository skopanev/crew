import {replyJsonDecision, replyJsonKeys} from '../reply-json-stop.mjs';

export default {
  id: 'crew.reply-json',
  async setup(ctx) {
    const keys = replyJsonKeys(ctx.options.replyJsonKeys);
    if (!keys.length) return;
    const registration = await ctx.session.hook('experimental.idle', async ({sessionID}) => {
      const messages = await ctx.session.context({sessionID});
      const user = messages.findLastIndex(message => message.type === 'user');
      if (user < 0) return;
      const last = messages.slice(user + 1).findLast(message => message.type === 'assistant');
      if (!last || last.error) return;
      const key = `reply-json/${sessionID}`;
      if (await ctx.storage.get(key) === messages[user].id) return;
      const text = last.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
      const result = replyJsonDecision(text, keys);
      if (result.decision !== 'block') return;
      // Record the attempt before admission. A plugin reload must not repeat it.
      await ctx.storage.set(key, messages[user].id);
      await ctx.session.synthetic({sessionID, text: result.reason});
    });
    return () => registration.dispose();
  },
};
