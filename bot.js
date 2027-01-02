import "dotenv/config";
import { Bot } from "grammy";
import { createBovaSearch } from "./requests.js";
import { registerOrderHandlers } from "./orders.js";

export const bot = new Bot(process.env.BOT_API_KEY);
const senderChatId = process.env.SENDER_CHAT_ID;
const getExternalID = createBovaSearch(process.env);

bot.api.setMyCommands(
  [
    { command: "details", description: "Запросить реквизиты по ID" },
    { command: "message", description: "Отправить текст — /message ПРОЕКТ ВАЛЮТА текст" },
  ],
  {
    scope: {
      type: "chat",
      chat_id: senderChatId,
    },
  }
);

bot.use((ctx, next) => {
  if (ctx.chat?.id.toString() === senderChatId) return next();
});

registerOrderHandlers(bot, getExternalID, process.env);
bot.start({ drop_pending_updates: true });
