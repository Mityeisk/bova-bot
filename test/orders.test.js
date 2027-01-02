import test from "node:test";
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { registerOrderHandlers } from "../orders.js";

const chats = {
  LEON_TRY_CHAT_ID: "-201",
  LEON_ARS_CHAT_ID: "-201",
  SLOTT_RUB_CHAT_ID: "-202",
  LEON_RUB_CHAT_ID: "-203",
};

function setup(env = chats) {
  const calls = [];
  const lookups = [];
  const bot = new Bot("test", { botInfo: { id: 1, username: "test_bot", is_bot: true } });
  bot.api.config.use(async (_, method, payload) => {
    calls.push({ method, ...payload });
    return { ok: true, result: true };
  });
  const lookup = async (id, direction = "m2b") => {
    lookups.push({ id, direction });
    if (id === "0") return { error: "Ордер не найден в Bova." };
    const [project, currency] = {
      1: ["LEON", "TRY"],
      2: ["SLOTT", "RUB"],
      3: ["LEON", "ARS"],
      4: ["LEON", "RUB"],
    }[id];
    return {
      externalId: `ext-${id}`, project, currency,
      requisit: `name & ${id}`, bank: "Bank", sum: "100",
    };
  };
  registerOrderHandlers(bot, lookup, env);
  let number = 0;
  const send = (message) => bot.handleUpdate({
    update_id: ++number,
    message: { chat: { id: -100 }, message_id: number, ...message },
  });
  const command = (text) => send({
    text, entities: [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0].length }],
  });
  return { calls, lookups, send, details: command, command, bot };
}

test("/details сохраняет порядок, указывает проект и валюту каждого ордера", async () => {
  const { calls, details, lookups } = setup();
  await details("/details  1\n2   0 ");
  assert.deepEqual(lookups.map(({ id }) => id), ["1", "2", "0"]);
  assert.ok(lookups.every(({ direction }) => direction === "m2b"));
  const [leon, slott, missing] = calls[0].text.split("\n\n");
  assert.match(leon, /ext-1.*PROJECT: <code>LEON<\/code>.*CURRENCY: <code>TRY<\/code>/s);
  assert.match(leon, /name &amp; 1/);
  assert.match(slott, /ext-2.*PROJECT: <code>SLOTT<\/code>.*CURRENCY: <code>RUB<\/code>/s);
  assert.match(missing, /не найден/);
  assert.doesNotMatch(missing, /PROJECT|CURRENCY|Bova ID/);
});

test("/details поддерживает все направления и различает ID в обратном поиске", async () => {
  const { calls, details, lookups } = setup();
  for (const direction of ["m2b", "b2m", "payout_m2b", "payout_b2m"]) {
    await details(`/details ${direction} 1`);
    assert.deepEqual(lookups.at(-1), { direction, id: "1" });
    const reverse = direction.endsWith("b2m");
    assert.ok(calls.at(-1).text.includes(`Ордер: <code>${reverse ? "ext-1" : "1"}</code>`));
    assert.ok(calls.at(-1).text.includes(`Bova ID: <code>${reverse ? "1" : "ext-1"}</code>`));
  }
  await details("/details payout_m2b");
  assert.equal(lookups.length, 4);
  assert.match(calls.at(-1).text, /Неправильный запрос/);
});

test("для фото и документа проект и валюта есть в подтверждении, подпись для ПС не меняется", async () => {
  const { calls, send } = setup();
  await send({ photo: [{ file_id: "photo" }], caption: "1 чек" });
  await send({ document: { file_id: "pdf" }, caption: "2\nчек" });
  assert.deepEqual(calls.map((call) => call.method),
    ["sendPhoto", "sendMessage", "sendDocument", "sendMessage"]);
  assert.deepEqual(calls.map((call) => call.chat_id), ["-201", -100, "-202", -100]);
  assert.equal(calls[0].caption, "ext-1\n1 чек");
  assert.equal(calls[2].caption, "ext-2\n2\nчек");
  assert.match(calls[1].text, /ext-1.*LEON.*TRY.*name &amp; 1/s);
  assert.match(calls[3].text, /ext-2.*SLOTT.*RUB.*name &amp; 2/s);
});

test("два альбома с разными ордерами сохраняют свои подписи и подтверждения", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, lookups, send } = setup();
  const photo = (media_group_id, file_id, caption) =>
    send({ media_group_id, caption, photo: [{ file_id }] });
  await photo("a", "a1", "1 чек");
  await photo("b", "b1");
  await photo("a", "a2");
  await photo("b", "b2", "2 чек");
  t.mock.timers.tick(1500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lookups.length, 2);
  const groups = calls.filter((call) => call.method === "sendMediaGroup");
  assert.deepEqual(groups.map((call) => call.chat_id), ["-201", "-202"]);
  assert.deepEqual(groups.map(({ media }) => media[0].caption), ["ext-1\n1 чек", "ext-2\n2 чек"]);
  assert.ok(groups.every(({ media }) => media.length === 2 && !media[1].caption));
  const replies = calls.filter((call) => call.method === "sendMessage");
  assert.match(replies[0].text, /ext-1.*LEON.*TRY/s);
  assert.match(replies[1].text, /ext-2.*SLOTT.*RUB/s);
  assert.deepEqual(replies.map((call) => call.reply_to_message_id), [1, 4]);
});

test("LEON TRY и ARS идут в общий канал, у LEON RUB и SLOTT RUB разные каналы", async () => {
  const { calls, send } = setup();
  for (const id of ["1", "3", "4", "2"]) {
    await send({ photo: [{ file_id: id }], caption: `${id} чек` });
  }
  const photos = calls.filter(({ method }) => method === "sendPhoto");
  assert.deepEqual(photos.map(({ chat_id }) => chat_id), ["-201", "-201", "-203", "-202"]);
});

test("без корректного ID канала доступен только поиск, запасной канал не используется", async () => {
  for (const chatId of [undefined, "", "wrong", "123"]) {
    const { calls, send, details } = setup({
      ...chats, LEON_RUB_CHAT_ID: chatId, DESTINATION_CHAT_ID: "-999",
    });
    await details("/details 4");
    await send({ document: { file_id: "pdf" }, caption: "4 чек" });
    assert.deepEqual(calls.map(({ chat_id }) => chat_id), [-100, -100]);
    assert.match(calls[0].text, /ext-4/);
    assert.match(calls[1].text, /LEON_RUB.*не отправлен/);
  }
});

test("/message выбирает точную пару и отправляет только текст без поиска", async () => {
  const { calls, lookups, command } = setup();
  await command("/message LEON ARS Проверьте  платёж\nID <123>");
  await command("/message@test_bot slott   rub  Второй запрос");
  assert.deepEqual(calls.map(({ chat_id }) => chat_id), ["-201", -100, "-202", -100]);
  assert.equal(calls[0].text, "Проверьте  платёж\nID <123>");
  assert.equal(calls[2].text, "Второй запрос");
  assert.equal(calls[1].reply_to_message_id, 1);
  assert.match(calls[1].text, /отправлено.*LEON_ARS/);
  assert.deepEqual(lookups, []);
});

test("/message не отправляет сообщение при ошибке формата или отсутствии чата", async () => {
  const { calls, lookups, command } = setup({ ...chats, LEON_USD_CHAT_ID: "wrong" });
  for (const text of ["/message", "/message текст", "/message LEON RUB  ", "/message LEON_RUB текст"]) {
    await command(text);
    assert.match(calls.at(-1).text, /Формат/);
  }
  await command("/message SLOTT TRY Текст");
  await command("/message LEON USD Текст");
  assert.match(calls.at(-2).text, /SLOTT_TRY.*не отправлено/);
  assert.match(calls.at(-1).text, /LEON_USD.*не отправлено/);
  assert.ok(calls.every(({ chat_id }) => chat_id === -100));
  assert.deepEqual(lookups, []);
});

test("/message сообщает оператору об ошибке Telegram", async () => {
  const { calls, command, bot } = setup();
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (payload.chat_id === "-202") throw new Error("Telegram error");
    return prev(method, payload, signal);
  });
  await command("/message SLOTT RUB Текст");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chat_id, -100);
  assert.match(calls[0].text, /Не удалось.*SLOTT_RUB/);
});

test("если совпадения нет, чек не пересылается", async () => {
  const { calls, send } = setup();
  await send({ photo: [{ file_id: "photo" }], caption: "0 чек" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chat_id, -100);
  assert.match(calls[0].text, /не найден/);
});

test("несколько документов в альбоме отклоняются до поиска", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, lookups, send } = setup();
  await send({ media_group_id: "a", document: { file_id: "a1" }, caption: "1 чек" });
  await send({ media_group_id: "a", document: { file_id: "a2" } });
  t.mock.timers.tick(1500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lookups.length, 0);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /по одному/);
});
