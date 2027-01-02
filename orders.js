const directions = new Set(["m2b", "b2m", "payout_m2b", "payout_b2m"]);

function getChatId(env, pair) {
  const id = env[`${pair}_CHAT_ID`]?.trim();
  return /^-[1-9]\d*$/.test(id) ? id : null;
}

function code(value) {
  const text = (value || "—")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<code>${text}</code>`;
}

function merchantFields({ project, currency }) {
  return `PROJECT: ${code(project)}\nCURRENCY: ${code(currency)}`;
}

async function orderDetails(getExternalID, id, direction) {
  const reverse = direction.endsWith("b2m");
  const result = await getExternalID(id, direction);
  if (result.error) {
    return `❗️${reverse ? "Bova ID" : "Ордер"}: ${code(id)}\n${result.error}`;
  }
  return [
    `🟢Ордер: ${code(reverse ? result.externalId : id)}`,
    `Bova ID: ${code(reverse ? id : result.externalId)}`,
    merchantFields(result),
    `Получатель: ${code(result.requisit)}`,
    `Банк: ${code(result.bank)}`,
    `Сумма: ${code(result.sum)}`,
  ].join("\n");
}

async function sendReceipt(ctx, messages, getExternalID, env) {
  const source = messages.find((message) => message.caption) || messages[0];
  const reply = { reply_to_message_id: source.message_id };
  if (source.media_group_id && messages.some((message) => message.document)) {
    await ctx.reply(
      "❗️По просьбе платёжной системы отправляйте PDF и несжатые файлы по одному.",
      reply
    );
    return;
  }

  const order = (source.caption || source.text || "").trim().split(/\s+/)[0];
  if (order && !/^\d+$/.test(order)) {
    await ctx.reply("❗️Неправильный запрос. Укажите ордер первым в запросе.", reply);
    return;
  }
  if (!order || messages.some((message) => !message.photo && !message.document)) {
    await ctx.reply("❗️Отправьте чек с запросом.", reply);
    return;
  }

  const result = await getExternalID(order);
  if (result.error) {
    await ctx.reply(`❗️${result.error}`, reply);
    return;
  }

  const pair = `${result.project}_${result.currency}`;
  const destinationChatId = getChatId(env, pair);
  if (!destinationChatId) {
    await ctx.reply(`❗️Для ${pair} не настроен чат. Чек не отправлен.`, reply);
    return;
  }

  const caption = `${result.externalId}\n${source.caption}`;
  try {
    if (messages.length > 1) {
      const media = messages.map((message, index) => ({
        type: "photo",
        media: message.photo.at(-1).file_id,
        caption: index === 0 ? caption : undefined,
      }));
      await ctx.api.sendMediaGroup(destinationChatId, media);
    } else if (source.document) {
      await ctx.api.sendDocument(destinationChatId, source.document.file_id, {
        caption,
      });
    } else {
      await ctx.api.sendPhoto(destinationChatId, source.photo.at(-1).file_id, {
        caption,
      });
    }
  } catch (error) {
    console.error("Ошибка при отправке чека:", error);
    await ctx.reply(
      "Произошла ошибка при пересылке. Пожалуйста, попробуйте снова.",
      reply
    );
    return;
  }

  await ctx.reply(
    [
      "🟢Запрос отправлен.",
      `Bova ID: ${code(result.externalId)}`,
      merchantFields(result),
      `Реквизиты: ${code(result.requisit)}`,
    ].join("\n"),
    { ...reply, parse_mode: "HTML" }
  );
}

export function registerOrderHandlers(bot, getExternalID, env) {
  bot.command("message", async (ctx) => {
    const reply = { reply_to_message_id: ctx.message.message_id };
    const match = ctx.match.trim().match(/^([a-z][a-z0-9]*)\s+([a-z]{3})\s+(.+)$/is);
    if (!match) {
      await ctx.reply(
        "Формат: /message <проект> <валюта> <текст>\nПример: /message SLOTT RUB Проверьте платёж",
        reply
      );
      return;
    }

    const [, project, currency, text] = match;
    const pair = `${project}_${currency}`.toUpperCase();
    const chatId = getChatId(env, pair);
    if (!chatId) {
      await ctx.reply(`❗️Для ${pair} не настроен чат. Сообщение не отправлено.`, reply);
      return;
    }

    try {
      await ctx.api.sendMessage(chatId, text);
    } catch {
      await ctx.reply(`❗️Не удалось отправить сообщение в чат ${pair}.`, reply);
      return;
    }
    await ctx.reply(`🟢Сообщение отправлено в чат ${pair}.`, reply);
  });

  bot.command("details", async (ctx) => {
    const reply = { reply_to_message_id: ctx.message.message_id };
    const orders = ctx.match.trim().split(/\s+/).filter(Boolean);
    const direction = directions.has(orders[0]) ? orders.shift() : "m2b";
    if (!orders.length) {
      await ctx.reply('❗️Неправильный запрос. Формат: "/details <ордер>".', reply);
      return;
    }

    // Ограничиваем число одновременных запросов при поиске нескольких ордеров.
    for (let i = 0; i < orders.length; i += 5) {
      const details = await Promise.all(
        orders.slice(i, i + 5).map((id) => orderDetails(getExternalID, id, direction))
      );
      await ctx.reply(details.join("\n\n"), { ...reply, parse_mode: "HTML" });
    }
  });

  const albums = new Map();
  bot.on("message", async (ctx) => {
    const message = ctx.message;
    if (message.new_chat_members || message.left_chat_member) return;
    if (message.entities?.[0]?.type === "bot_command") return;

    const groupId = message.media_group_id;
    if (!groupId) {
      return sendReceipt(ctx, [message], getExternalID, env);
    }

    // Ищем ордер один раз по подписи уже собранного альбома.
    const album = albums.get(groupId) || { messages: [] };
    album.messages.push(message);
    albums.set(groupId, album);
    clearTimeout(album.timer);
    album.timer = setTimeout(() => {
      albums.delete(groupId);
      sendReceipt(ctx, album.messages, getExternalID, env)
        .catch((error) => console.error("Ошибка при обработке альбома:", error));
    }, 1500);
  });
}
