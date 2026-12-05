import { chromium, errors, type Browser, type Page } from "playwright";
import {
  detectCategory,
  detectDiscountType,
  extractDiscountValue,
  parseSpanishDate,
  type RawPromo,
} from "./types";
import { savePromos, logScraperRun } from "../lib/db";

const BANK_ID = "banco-industrial" as const;
const CATALOG_URL = "https://www.corporacionbi.com/sv/bancoindustrialsv/promociones/";
const PROMO_CARD = "main article.card-promociones-item";
const PROMO_TERMS = "main .post-content";
const INCAPSULA_PAGE = 'html:has(meta[name="robots"][content="noindex,nofollow" i]) script[src^="/_Incapsula_Resource"]';

class BankAccessError extends Error {}

async function openBankPage(page: Page, url: string, selector: string) {
  const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const status = response?.status();
  if (status === 403 || status === 429) {
    throw new BankAccessError(`Banco Industrial restringió el acceso (HTTP ${status}).`);
  }
  if (!response?.ok()) {
    throw new Error(`Página de Banco Industrial no disponible (HTTP ${status ?? "sin respuesta"}): ${url}`);
  }
  try {
    await page.locator(selector).first().waitFor({ timeout: 15_000 });
  } catch (error) {
    if (error instanceof errors.TimeoutError && await page.locator(INCAPSULA_PAGE).count()) {
      throw new BankAccessError("Incapsula mostró una pantalla de seguridad en Banco Industrial.");
    }
    throw error;
  }
}

function parseValidity(text: string): string | null {
  const normalized = text.replace(/(\d{1,2}\s+de\s+[a-z]+)\s+(?:del?\s+)?(\d{4})\b/gi, "$1 de $2");
  const year = text.match(/\bdurante (?:todo )?(\d{4})\b/i)?.[1];
  return parseSpanishDate(normalized) ?? (year ? parseSpanishDate(`31/12/${year}`) : null);
}

export async function bancoIndustrialScraper(): Promise<void> {
  const startedAt = new Date().toISOString();
  let browser: Browser | undefined;

  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const visibleCards = `${PROMO_CARD}:visible`;
    await openBankPage(page, CATALOG_URL, visibleCards);

    const cards = await page.locator(visibleCards).evaluateAll((elements) =>
      elements.map((card) => {
        const link = card.querySelector<HTMLAnchorElement>(".ppx-card-title a");
        const image = card.querySelector<HTMLImageElement>("img");
        const imageSource = image?.getAttribute("data-lazy-src") || image?.src;
        return {
          title: link?.textContent?.trim(),
          sourceUrl: link?.href,
          imageUrl: imageSource && !imageSource.startsWith("data:")
            ? new URL(imageSource, document.baseURI).href
            : null,
          validity: card.querySelector(".ppx-card-meta-validez")?.textContent?.trim() ?? "",
        };
      }),
    );

    const rawPromos: RawPromo[] = [];
    const catalogUrl = new URL(CATALOG_URL);
    for (const { title, sourceUrl, imageUrl, validity } of cards) {
      if (!title || !sourceUrl) throw new Error("Tarjeta de Banco Industrial sin título o enlace.");
      const url = new URL(sourceUrl);
      if (url.origin !== catalogUrl.origin || !url.pathname.startsWith(catalogUrl.pathname)
        || url.pathname === catalogUrl.pathname) {
        throw new Error(`Enlace inesperado en el catálogo de Banco Industrial: ${sourceUrl}`);
      }

      await openBankPage(page, sourceUrl, PROMO_TERMS);
      const terms = (await page.locator(PROMO_TERMS).first().innerText()).trim();
      if (!terms) throw new Error(`Detalle de Banco Industrial sin contenido: ${sourceUrl}`);
      const listedExpiry = parseValidity(validity);
      const termsExpiry = terms.split(/\n+|[.!?]\s+/)
        .filter((line) => /^(?:promoci[oó]n\s+)?v[aá]lid[oa]\b|^vigencia\b|\bdurante\b|\blos d[ií]as\b/i.test(line.trim()))
        .map(parseValidity)
        .find((date) => date !== null);
      const description = listedExpiry && termsExpiry && listedExpiry !== termsExpiry
        ? terms
        : [validity, terms].filter(Boolean).join("\n\n");
      const combined = `${title} ${description}`;
      rawPromos.push({
        bankId: BANK_ID,
        title,
        description,
        categoryId: detectCategory(combined),
        discountType: detectDiscountType(combined),
        discountValue: extractDiscountValue(combined),
        expiresAt: termsExpiry ?? listedExpiry,
        imageUrl,
        sourceUrl,
      });
    }

    await savePromos(rawPromos);
    await logScraperRun({
      bankId: BANK_ID,
      status: "success",
      promosFound: rawPromos.length,
      errorType: null,
      errorMessage: null,
      startedAt,
    });
    console.log(`[${BANK_ID}] ${rawPromos.length} promos procesadas`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[${BANK_ID}] Error:`, message);
    await logScraperRun({
      bankId: BANK_ID,
      status: "error",
      promosFound: 0,
      errorType: error instanceof BankAccessError ? "ip-blocked"
        : error instanceof errors.TimeoutError ? "timeout" : "unknown",
      errorMessage: message,
      startedAt,
    });
    throw error;
  } finally {
    await browser?.close();
  }
}
