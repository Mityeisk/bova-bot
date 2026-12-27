import axios from "axios";
import * as cheerio from "cheerio";

const searchUrl = "https://api-monitoring.bovapay.eu/id_search";
const currencies = new Set(Intl.supportedValuesOf("currency"));

function readMerchants(env) {
  const merchants = [];
  for (const [name, value] of Object.entries(env)) {
    const match = /^([A-Z][A-Z0-9]*)_([A-Z]{3})$/.exec(name);
    // ALL — также код албанского лека. LC_ALL задаёт локаль процесса.
    if (!match || name === "LC_ALL" || !value?.trim()) continue;
    const [, project, currency] = match;
    if (!currencies.has(currency)) continue;
    merchants.push({ project, currency, token: value.trim() });
  }
  if (!merchants.length) {
    throw new Error("Укажите в ENV хотя бы один ключ Bova в формате LEON_RUB.");
  }
  return merchants;
}

function parseResult($) {
  const result = $(".result").first();
  const heading = result.find("h2").first();
  const externalId = heading.text().trim();
  if (
    !externalId ||
    /не найден|нет данных|not found|no results|^[-–—]+$/i.test(externalId)
  ) {
    return null;
  }
  // Текст ошибки из заголовка нельзя подставлять в подпись к чеку.
  if (
    heading.closest(".error").length ||
    /^(error|null|undefined)$/i.test(externalId) ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(externalId)
  ) {
    throw new Error("Неожиданный формат ID Bova.");
  }

  const field = (row) => result.find(`tr:nth-child(${row}) td.pl`).text().trim();
  return { externalId, requisit: field(2), bank: field(3), sum: field(4) };
}

function createMerchantSearch(http, url, { project, currency, token }) {
  // Одновременные запросы к одному мерчанту ждут один и тот же вход.
  let session;

  async function login() {
    const response = await http.post(url, new URLSearchParams({ token }));
    const cookie = response.headers["set-cookie"]
      ?.find((header) => header.startsWith("id_search="))
      ?.split(";", 1)[0];
    if (!cookie || cookie === "id_search=") {
      throw new Error("Bova не выдала cookie.");
    }
    return cookie;
  }

  return async function search(id, direction) {
    for (let attempt = 0; attempt < 2; attempt++) {
      session ??= login().catch((error) => {
        session = undefined;
        throw error;
      });
      const current = session;
      const response = await http.get(url, {
        params: { direction, id },
        headers: { Cookie: await current },
        validateStatus: (status) => status < 400 || [401, 403, 404].includes(status),
      });
      if (response.status === 404) return null;
      const $ = cheerio.load(response.data);
      if (response.status >= 300 || $('input[name="token"]').length) {
        // Запоздалый ответ со старой cookie не должен сбрасывать новую сессию.
        if (session === current) session = undefined;
        continue;
      }
      const result = parseResult($);
      return result && { ...result, project, currency };
    }
    throw new Error("Bova отклонила авторизацию.");
  };
}

// Старый REQUEST_URL не должен получить ключи при обновлении бота.
export function createBovaSearch(env, url = searchUrl) {
  const http = axios.create({
    headers: { Accept: "text/html" },
    responseType: "text",
    timeout: 10000,
    // Забираем cookie из ответа на POST, не переходя по Location.
    maxRedirects: 0,
    validateStatus: (status) => status >= 200 && status < 400,
  });
  const merchants = readMerchants(env);
  const searches = merchants.map((merchant) =>
    createMerchantSearch(http, url, merchant)
  );

  return async function getExternalID(id, direction = "m2b") {
    const responses = await Promise.allSettled(
      searches.map((search) => search(id, direction))
    );
    const matches = [];
    let failed = false;
    for (const [index, response] of responses.entries()) {
      if (response.status === "rejected") {
        failed = true;
        const { project, currency } = merchants[index];
        // Ошибки Axios могут содержать ключ или cookie в конфигурации запроса.
        console.warn(`Не удалось выполнить поиск Bova для ${project}_${currency}.`);
      } else if (response.value) {
        matches.push(response.value);
      }
    }

    if (matches.length > 1) {
      const pairs = matches.map(({ project, currency }) => `${project}_${currency}`);
      return {
        error: `Ордер найден у нескольких мерчантов (${pairs.join(", ")}). Проверьте ID.`,
      };
    }
    if (matches.length === 1) return matches[0];
    if (failed) {
      return {
        error: "Не удалось проверить всех мерчантов Bova. Повторите запрос позже.",
      };
    }
    return { error: "Ордер не найден в Bova." };
  };
}
