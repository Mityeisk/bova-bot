import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createBovaSearch } from "../requests.js";

function login(cookie) {
  return {
    status: 302,
    headers: {
      location: "/id_search",
      "set-cookie": ["other=test", `id_search=${cookie}; Path=/; HttpOnly; Secure`],
    },
  };
}

function found(id) {
  return {
    body: `<div class="result"><h2> ${id} </h2>
      <table>
        <tr><td>Ордер</td></tr>
        <tr><td class="pl"> Получатель </td></tr>
        <tr><td class="pl">Банк</td></tr>
        <tr><td class="pl">100.00</td></tr>
      </table></div>`,
  };
}

// Выполняем настоящие запросы Axios только к локальному серверу, без ключей Bova.
async function mockBova(t, keys, respond) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://localhost");
    const call = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      token: new URLSearchParams(body).get("token"),
      cookie: req.headers.cookie,
      type: req.headers["content-type"],
    };
    calls.push(call);
    const response = await respond(call);
    res.writeHead(response.status || 200, response.headers);
    res.end(response.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/id_search`;
  return { calls, search: createBovaSearch(keys, url) };
}

test("без ключей мерчантов поиск не запускается", () => {
  assert.throws(() => createBovaSearch({
    BOT_API_KEY: "unused", REQUEST_URL: "unused", NODE_ENV: "test",
    LC_ALL: "C", LEON_TRY: "  ", SENDER_CHAT_ID: "unused",
  }), /LEON_RUB/);
});

test("все пары ищут параллельно с разными cookie, вход один раз на пару", async (t) => {
  const keys = { LEON_RUB: "a+&=", LEON_TRY: "b", SLOTT_RUB: "c", SLOTT_USD: "" };
  const cookies = { "a+&=": "one", b: "two%2B%3D", c: "three" };
  const { calls, search } = await mockBova(t, keys, ({ method, token, cookie, query }) => {
    if (method === "POST") return login(cookies[token]);
    if (cookie === "id_search=two%2B%3D" && query.id === "001") return found("B-1");
    if (cookie === "id_search=three" && query.id === "002") return found("B-2");
    return { body: '<div class="result"><h2>Ордер не найден</h2></div>' };
  });

  const [first, second] = await Promise.all([search("001"), search("002")]);
  assert.deepEqual(first, {
    project: "LEON", currency: "TRY", externalId: "B-1",
    requisit: "Получатель", bank: "Банк", sum: "100.00",
  });
  assert.equal(second.project, "SLOTT");
  assert.equal(second.currency, "RUB");
  assert.equal(second.externalId, "B-2");
  assert.match((await search("003", "payout_m2b")).error, /не найден/);

  const posts = calls.filter((call) => call.method === "POST");
  assert.deepEqual(posts.map((call) => call.token).sort(), ["a+&=", "b", "c"]);
  assert.ok(posts.every((call) => call.type.startsWith("application/x-www-form-urlencoded")));
  assert.ok(calls.every((call) => call.path === "/id_search"));
  for (const id of ["001", "002", "003"]) {
    const gets = calls.filter((call) => call.query.id === id);
    assert.deepEqual(gets.map((call) => call.cookie).sort(),
      ["id_search=one", "id_search=three", "id_search=two%2B%3D"]);
    for (const call of gets) {
      assert.deepEqual(call.query, { direction: id === "003" ? "payout_m2b" : "m2b", id });
    }
  }
});

test("повторный вход при истечении cookie совместно используется несколькими запросами", async (t) => {
  let logins = 0;
  const { search } = await mockBova(t, { LEON_RUB: "a" }, ({ method, cookie, query }) => {
    if (method === "POST") return login(++logins);
    if (cookie === "id_search=1") {
      return query.id === "1" ? { status: 401 } : { body: '<input name="token">' };
    }
    return found(query.id);
  });
  const results = await Promise.all([search("1"), search("2")]);
  assert.deepEqual(results.map((result) => result.externalId), ["1", "2"]);
  assert.equal(logins, 2);
});

test("ошибка ключа не скрывает совпадение и не выдаётся за отсутствие ордера", async (t) => {
  const log = t.mock.method(console, "warn", () => {});
  const { search } = await mockBova(t, { A_USD: "secret", B_RUB: "ok" }, (call) => {
    if (call.token === "secret") return { status: 401 };
    if (call.method === "POST") return login("private");
    return call.query.id === "1" ? found("ok") : { status: 404 };
  });
  assert.equal((await search("1")).project, "B");
  const result = await search("2");
  assert.match(result.error, /Не удалось проверить/);
  const logs = log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  assert.match(logs, /A_USD/);
  assert.doesNotMatch(logs + result.error, /secret|private/);
});

test("при повторном отказе в доступе попытки прекращаются", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { search, calls } = await mockBova(t, { LEON_RUB: "a" }, ({ method }) =>
    method === "POST" ? login("refused") : { status: 403 }
  );
  assert.match((await search("1")).error, /Не удалось проверить/);
  assert.equal(calls.length, 4);
});

test("при совпадении у двух мерчантов не выбираем случайный ID", async (t) => {
  const { search } = await mockBova(t, { A_USD: "x", B_RUB: "y" }, (call) =>
    call.method === "POST" ? login(call.token) : found("B-1")
  );
  assert.match((await search("1")).error, /нескольких мерчантов/);
});

test("пустая выдача и страница ошибки не становятся ID чека", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { search } = await mockBova(t, { LEON_RUB: "a" }, ({ method, query }) => {
    if (method === "POST") return login("example");
    if (query.id === "1") return { body: "<html></html>" };
    if (query.id === "2") return found("Ошибка сервиса");
    if (query.id === "3") return found("Error");
    return { status: 503 };
  });
  assert.match((await search("1")).error, /не найден/);
  for (const id of ["2", "3", "4"]) {
    assert.match((await search(id)).error, /Не удалось проверить/);
  }
});

test("после входа без id_search бот не делает анонимный поиск и может войти позже", async (t) => {
  t.mock.method(console, "warn", () => {});
  let logins = 0;
  const { calls, search } = await mockBova(t, { SLOTT_RUB: "b" }, ({ method }) => {
    if (method === "GET") return found("B-123");
    if (++logins === 1) return { headers: { "set-cookie": ["other=test"] } };
    return login("second");
  });
  assert.match((await search("1")).error, /Не удалось проверить/);
  assert.equal(calls.length, 1);
  assert.equal((await search("1")).externalId, "B-123");
  assert.equal(logins, 2);
});
