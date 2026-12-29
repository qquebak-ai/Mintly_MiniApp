/* Кошелёк приложения в сетях EVM: BNB Chain, Base и Ethereum.
 *
 * Адрес один на все три сети и выводится из той же фразы в двадцать
 * четыре слова, что и кошельки TON и Solana, по стандартному пути
 * m/44'/60'/0'/0/0. Это тот же адрес, который покажет MetaMask или
 * любой другой кошелёк, если ввести в него эту фразу: деньги не заперты
 * в приложении.
 *
 * Защита — та же, что у кошельков TON и Solana:
 *   — сервер подписывает только три вида действий: запуск токена на
 *     своей фабрике, покупку и продажу на ней же. Адрес контракта не
 *     приходит из запроса — он берётся из настроек сети;
 *   — ключ шифруется AES-256-GCM ключом площадки (APP_WALLET_KEY), а
 *     владелец подмешан связанными данными;
 *   — каждое действие пишется в журнал wallet_ops: повтор того же
 *     нажатия не уходит в сеть второй раз, шквал отсекается.
 *
 * Переменные окружения:
 *   APP_WALLET_KEY                         — тот же, что у других кошельков;
 *   EVM_CURVE_BSC, EVM_CURVE_BASE, EVM_CURVE_ETH — адреса фабрик
 *     (contracts/evm/deploy.mjs). Пока адреса нет, запуск в этой сети
 *     выключен, а адрес и баланс всё равно показываются;
 *   EVM_RPC_BSC, EVM_RPC_BASE, EVM_RPC_ETH  — свои узлы (необязательно).
 */

import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { нуженВторойКлюч } from "./_second.js";
import { занятьПоОчереди } from "./_walletLock.js";
import { скоростьИз, наценка, монетыЗаСкорость, списатьМонетыЗаСкорость } from "./_speed.js";
import { быстрыйОстаток } from "./_остаток.js";
import { ВНУТРЕННИЙ_ВХОД } from "./_внутри.js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
export const ПУТЬ_EVM = "m/44'/60'/0'/0/0";

/* Пока площадка проверяется, сети EVM — тестовые: BNB Chain testnet,
   Base Sepolia и Sepolia, монеты на газ там бесплатные. Боевые сети —
   только явно, EVM_MAINNET=1. Адрес кошелька в обоих режимах один: он
   выводится из фразы и от сети не зависит. */
export const ТЕСТОВЫЕ = process.env.EVM_MAINNET !== "1";

const БОЕВЫЕ = {
  bsc: {
    chainId: 56, имя: "BNB Chain", монета: "BNB", обозреватель: "https://bscscan.com",
    rpc: process.env.EVM_RPC_BSC || "https://bsc-dataseed.bnbchain.org",
    // Роутеры V2 сверены по сети: factory() и WETH() совпадают с теми,
    // куда фабрика кривой выводит токен (contracts/evm/deploy.mjs).
    роутер: "0x10ED43C718714eb63d5aA57B78B54704E256024E", // PancakeSwap V2
    стейблы: [
      { тикер: "USDT", адрес: "0x55d398326f99059fF775485246999027B3197955", знаков: 18 },
      { тикер: "USDC", адрес: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", знаков: 18 },
    ],
  },
  base: {
    chainId: 8453, имя: "Base", монета: "ETH", обозреватель: "https://basescan.org",
    rpc: process.env.EVM_RPC_BASE || "https://mainnet.base.org",
    роутер: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24", // Uniswap V2
    стейблы: [
      { тикер: "USDC", адрес: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", знаков: 6 },
      { тикер: "USDT", адрес: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", знаков: 6 },
    ],
  },
  eth: {
    chainId: 1, имя: "Ethereum", монета: "ETH", обозреватель: "https://etherscan.io",
    rpc: process.env.EVM_RPC_ETH || "https://ethereum-rpc.publicnode.com",
    роутер: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D", // Uniswap V2
    стейблы: [
      { тикер: "USDT", адрес: "0xdAC17F958D2ee523a2206206994597C13D831ec7", знаков: 6 },
      { тикер: "USDC", адрес: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", знаков: 6 },
    ],
  },
};

// В тестовых сетях настоящих стейблов нет — только монета сети.
const ТЕСТОВЫЕ_СЕТИ = {
  bsc: { chainId: 97, имя: "BNB Chain", монета: "BNB", обозреватель: "https://testnet.bscscan.com", rpc: process.env.EVM_RPC_BSC || "https://bsc-testnet-rpc.publicnode.com", роутер: "0xD99D1c33F9fC3444f8101754aBC46c52416550D1", стейблы: [] },
  base: { chainId: 84532, имя: "Base", монета: "ETH", обозреватель: "https://sepolia.basescan.org", rpc: process.env.EVM_RPC_BASE || "https://sepolia.base.org", роутер: "0x1689E7B1F10000AE47eBfE339a4f69dECd19F602", стейблы: [] },
  eth: { chainId: 11155111, имя: "Ethereum", монета: "ETH", обозреватель: "https://sepolia.etherscan.io", rpc: process.env.EVM_RPC_ETH || "https://ethereum-sepolia-rpc.publicnode.com", роутер: "0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3", стейблы: [] },
};

export const СЕТИ = Object.fromEntries(Object.entries(ТЕСТОВЫЕ ? ТЕСТОВЫЕ_СЕТИ : БОЕВЫЕ).map(([к, с]) => [к, {
  ...с,
  // Номер сети можно задать явно — так проверка на локальной сети
  // подставляет свой.
  chainId: Number(process.env[`EVM_CHAIN_${к.toUpperCase()}`]) || с.chainId,
  фабрика: (process.env[`EVM_CURVE_${к.toUpperCase()}`] || "").trim(),
}]));

// Только то, что сервер вызывает у фабрики и токена.
const ABI_КРИВОЙ = [
  "function create(string n, string s, string u, uint256 minTokensOut) payable returns (address)",
  "function buy(address token, uint256 minTokensOut) payable",
  "function sell(address token, uint256 tokensIn, uint256 minNativeOut)",
  "function quoteBuy(address token, uint256 amountIn) view returns (uint256 tokensOut, uint256 spent)",
  "function quoteSell(address token, uint256 tokensIn) view returns (uint256)",
  "function curves(address) view returns (address creator, uint128 realNative, uint128 sold, bool graduated)",
  "function virtualNative() view returns (uint256)",
  "function launchFee() view returns (uint256)",
  "event Created(address indexed token, address indexed creator, string name, string symbol, string uri)",
];
const ABI_ТОКЕНА = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
];
// После выхода на биржу сделки идут через роутер V2 той же биржи, куда
// кривая сама завела пару.
const ABI_РОУТЕРА = [
  "function WETH() view returns (address)",
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
];
const ВИРТ_ТОКЕНОВ = 1_073_000_000n * 10n ** 18n;
const ПРОДАЁТСЯ = 800_000_000n * 10n ** 18n;

let эфир = null;
async function ethersLib() {
  if (!эфир) эфир = await import("ethers");
  return эфир;
}

const провайдеры = new Map();
async function провайдер(сеть) {
  if (!провайдеры.has(сеть)) {
    const { JsonRpcProvider, Network, FetchRequest } = await ethersLib();
    const с = СЕТИ[сеть];
    /* Срок на запрос — пятнадцать секунд. По умолчанию библиотека ждёт
       ответа узла пять минут, а отправка сделки идёт под очередью
       кошелька: один зависший запрос держал бы все сделки человека. */
    const запрос = new FetchRequest(с.rpc);
    запрос.timeout = 15_000;
    провайдеры.set(сеть, new JsonRpcProvider(запрос, Network.from(с.chainId), { staticNetwork: true }));
  }
  return провайдеры.get(сеть);
}

// Для проверки на локальной сети (contracts/evm/test-server.mjs): база
// в памяти вместо Supabase. В работе не задаётся.
let тестоваяБаза = null;
export function заменитьБазуДляПроверки(db) { тестоваяБаза = db; }

/* Ключ EVM-кошелька человека — для подписи на Hyperliquid (api/hyperliquid.js).
   Тот же кошелёк и тот же адрес, что в приложении: строка берётся из базы,
   а заводится, только если её ещё нет, — тем же путём, что и здесь. */
export async function подписьEVMЧеловека(db, user) {
  const набор = ключи();
  if (!набор) throw new Error("not_configured");
  const строка = await кошелёк(db, user, набор);
  const { Wallet } = await ethersLib();
  const тайна = расшифровать(строка, набор, user.id);
  if (!тайна.startsWith("hex:")) throw new Error("ключ кошелька не того вида");
  const w = new Wallet("0x" + тайна.slice(4));
  if (w.address.toLowerCase() !== String(строка.address).toLowerCase()) throw new Error("ключ не от этого адреса");
  return w;
}

function admin() {
  if (тестоваяБаза) return тестоваяБаза;
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) return null;
  return createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
}

function разобратьКлюч(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  try {
    const b = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, "hex") : Buffer.from(s, "base64");
    return b.length === 32 ? b : null;
  } catch { return null; }
}

const меткаКлюча = (к) => crypto.createHash("sha256").update(к).digest("hex").slice(0, 8);
function ключи() {
  const текущий = разобратьКлюч(process.env.APP_WALLET_KEY);
  if (!текущий) return null;
  const прежний = разобратьКлюч(process.env.APP_WALLET_KEY_OLD);
  const набор = new Map([[меткаКлюча(текущий), текущий]]);
  if (прежний) набор.set(меткаКлюча(прежний), прежний);
  return { текущий, метка: меткаКлюча(текущий), набор };
}

function зашифровать(данные, ключ, владелец) {
  const соль = crypto.randomBytes(12);
  const шифр = crypto.createCipheriv("aes-256-gcm", ключ, соль);
  шифр.setAAD(Buffer.from(String(владелец)));
  const тело = Buffer.concat([шифр.update(данные), шифр.final()]);
  return Buffer.concat([соль, шифр.getAuthTag(), тело]).toString("base64");
}

function расшифровать(строка, набор, владелец) {
  const b = Buffer.from(String(строка.secret_enc), "base64");
  const порядок = строка.key_id && набор.набор.has(строка.key_id) ? [набор.набор.get(строка.key_id)] : [...набор.набор.values()];
  for (const ключ of порядок) {
    try {
      const шифр = crypto.createDecipheriv("aes-256-gcm", ключ, b.subarray(0, 12));
      шифр.setAuthTag(b.subarray(12, 28));
      шифр.setAAD(Buffer.from(String(владелец)));
      return Buffer.concat([шифр.update(b.subarray(28)), шифр.final()]).toString("utf8");
    } catch { /* следующий ключ */ }
  }
  throw new Error("ключ кошелька не читается");
}

async function хозяин(req, db) {
  const заголовок = req.headers.authorization || "";
  const токен = заголовок.startsWith("Bearer ") ? заголовок.slice(7).trim() : "";
  if (!токен) return null;
  const { data, error } = await db.auth.getUser(токен);
  if (error || !data || !data.user) return null;
  return data.user;
}

const ПОЛЯ = "user_id, chain, address, secret_enc, key_id, payout_address";

/* Строка кошелька: одна на все три сети, chain = "evm". Ключ выводится
   из общей фразы один раз и дальше хранится зашифрованным — как у TON. */
async function кошелёк(db, user, набор) {
  const { data, error: walletError } = await db.from("app_wallets").select(ПОЛЯ).eq("user_id", user.id).eq("chain", "evm").maybeSingle();
  if (walletError) throw new Error("wallet_unavailable");
  if (data) {
    if (data.key_id && !набор.набор.has(data.key_id)) throw new Error("wallet_key_unavailable");
    return data;
  }
  const { HDNodeWallet } = await ethersLib();
  const { фразаПользователя } = await import("./_seed.js");
  const фраза = await фразаПользователя(db, user, набор);
  const к = HDNodeWallet.fromPhrase(фраза, undefined, ПУТЬ_EVM);
  const строка = {
    user_id: user.id,
    chain: "evm",
    address: к.address,
    secret_enc: зашифровать(Buffer.from(`hex:${к.privateKey.slice(2)}`), набор.текущий, user.id),
    key_id: набор.метка,
  };
  const { error } = await db.from("app_wallets").insert(строка);
  if (error) {
    const { data: снова } = await db.from("app_wallets").select(ПОЛЯ).eq("user_id", user.id).eq("chain", "evm").maybeSingle();
    if (снова) return снова;
    throw new Error(error.message);
  }
  return строка;
}

async function подписант(строка, набор, user, сеть) {
  const { Wallet } = await ethersLib();
  const тайна = расшифровать(строка, набор, user.id);
  if (!тайна.startsWith("hex:")) throw new Error("ключ кошелька не того вида");
  const w = new Wallet("0x" + тайна.slice(4), await провайдер(сеть));
  // Адрес из ключа обязан совпасть с записанным: иначе строку подменили.
  if (w.address.toLowerCase() !== String(строка.address).toLowerCase()) throw new Error("ключ не от этого адреса");
  return w;
}

/* Остатки по всем трём сетям разом. Сеть, которая не ответила, — null,
   а не ноль: ноль при деньгах на кошельке хуже честного «не знаем».
   Каждая сеть — быстрым путём (api/_остаток.js) и сама по себе: раньше
   ответ ждал самую медленную из трёх, и задумавшийся узел Ethereum на
   пятнадцать секунд оставлял без остатка окна BNB Chain и Base. */
async function остатки(адрес, { свежее = false } = {}) {
  const { Contract, formatUnits } = await ethersLib();
  const итог = {};
  await Promise.all(Object.entries(СЕТИ).map(async ([ключ, с]) => {
    const прочитать = async () => {
      try {
        const п = await провайдер(ключ);
        const [родная, ...стейблы] = await Promise.all([
          п.getBalance(адрес),
          ...с.стейблы.map((т) => new Contract(т.адрес, ABI_ТОКЕНА, п).balanceOf(адрес).catch(() => null)),
        ]);
        return {
          native: Number(formatUnits(родная, 18)),
          coin: с.монета,
          tokens: Object.fromEntries(с.стейблы.map((т, i) => [т.тикер, стейблы[i] == null ? null : Number(formatUnits(стейблы[i], т.знаков))])),
        };
      } catch {
        return null;
      }
    };
    итог[ключ] = (await быстрыйОстаток(`evm:${ключ}:${адрес}`, прочитать, { свежее })) || { native: null, coin: с.монета, tokens: {} };
  }));
  return итог;
}

const ОПЕРАЦИЙ_В_МИНУТУ = 6;
async function начать(db, user, { дело, сеть, сумма = 0, адрес = null, ключЗапроса = null, ip = null }) {
  const минуту = new Date(Date.now() - 60_000).toISOString();
  const { count } = await db.from("wallet_ops").select("id", { count: "exact", head: true }).eq("user_id", user.id).gt("created_at", минуту);
  if ((count || 0) >= ОПЕРАЦИЙ_В_МИНУТУ) throw Object.assign(new Error("слишком часто"), { код: 429 });
  const { data, error } = await db.from("wallet_ops")
    .insert({ user_id: user.id, chain: сеть, kind: дело, amount: сумма, address: адрес, request_key: ключЗапроса, ip })
    .select("id").single();
  if (error) {
    if (ключЗапроса) {
      const { data: прошлая } = await db.from("wallet_ops").select("id, signature").eq("user_id", user.id).eq("request_key", ключЗапроса).maybeSingle();
      if (прошлая) return { повтор: true, id: прошлая.id, signature: прошлая.signature };
    }
    throw new Error(error.message);
  }
  return { повтор: false, id: data.id };
}
async function завершить(db, id, signature) {
  if (id) await db.from("wallet_ops").update({ signature: signature || null }).eq("id", id);
}

/* Транзакция так и не ушла в сеть (нет газа, узел отказал) — строки в
   журнале быть не должно: иначе в истории висела операция, которой не
   было, она съедала предел за сутки, а ключ запроса на честный повтор
   отвечал «уже сделано». Ушедшую в сеть, даже неудачную, не трогаем —
   за неё списан газ, и в истории ей место. */
async function отменить(db, id) {
  if (!id) return;
  try { await db.from("wallet_ops").delete().eq("id", id); } catch { /* журнал не главнее самой ошибки */ }
}

/* Состояние кривой в виде, который понимает приложение: собрано, продано,
   цена одного токена в монете сети и доля пути до биржи. */
export async function состояниеКривой(сеть, токен) {
  const с = СЕТИ[сеть];
  if (!с || !с.фабрика) return null;
  const { Contract, formatUnits } = await ethersLib();
  const к = new Contract(с.фабрика, ABI_КРИВОЙ, await провайдер(сеть));
  const [c, вирт] = await Promise.all([к.curves(токен), к.virtualNative()]);
  if (c.creator === "0x0000000000000000000000000000000000000000") return null;
  const x = вирт + c.realNative;
  const y = ВИРТ_ТОКЕНОВ - c.sold;
  const цена = Number(formatUnits((x * 10n ** 18n) / y, 18));
  return {
    creator: c.creator,
    realNative: Number(formatUnits(c.realNative, 18)),
    sold: Number(formatUnits(c.sold, 18)),
    graduated: c.graduated,
    price: цена,
    progress: Number((c.sold * 10000n) / ПРОДАЁТСЯ) / 10000,
    // Сколько будет собрано к выходу на биржу: вирт·(1073/273 − 1).
    graduationNative: Number(formatUnits((вирт * ВИРТ_ТОКЕНОВ) / (ВИРТ_ТОКЕНОВ - ПРОДАЁТСЯ) - вирт, 18)),
    // Виртуальные запасы — для картинки в чате (api/chart.js): по ним
    // рисуется сама кривая, пока по токену не прошло ни одной сделки.
    virtualNative: Number(formatUnits(вирт, 18)),
    virtualTokens: Number(formatUnits(ВИРТ_ТОКЕНОВ, 18)),
    coin: с.монета,
  };
}

let кешЗапасов = null;
async function виртуальныеЗапасы() {
  if (кешЗапасов) return кешЗапасов;
  const { Contract, formatUnits } = await ethersLib();
  const итог = {};
  await Promise.all(Object.entries(СЕТИ).filter(([, с]) => с.фабрика).map(async ([к, с]) => {
    try {
      итог[к] = Number(formatUnits(await new Contract(с.фабрика, ABI_КРИВОЙ, await провайдер(к)).virtualNative(), 18));
    } catch { /* узел не ответил — экран возьмёт запасной */ }
  }));
  if (Object.keys(итог).length) кешЗапасов = итог;
  return итог;
}

/* Скорость сделки — доплата за место в ближайшем блоке, как в Solana.
   Блок EVM берёт сначала тех, кто дал больше чаевых валидатору (EIP-1559),
   а в BNB Chain — тех, у кого выше цена газа. «Обычно» — ровно то, что
   советует сам узел; «Быстро» и «Молния» — вдвое и вчетверо больше
   чаевых. Платит покупатель: доплата уходит в газ его же сделки. */
const МНОЖИТЕЛЬ_СКОРОСТИ = { normal: 10n, fast: 20n, turbo: 40n };
// Цены газа помним три секунды: спрашивать их на каждую сделку — лишний
// круг к узлу, а за три секунды они не уходят далеко.
const ценыГаза = new Map(); // сеть -> { до, г }
async function данныеГаза(сеть) {
  const было = ценыГаза.get(сеть);
  if (было && было.до > Date.now()) return было.г;
  const г = await (await провайдер(сеть)).getFeeData();
  ценыГаза.set(сеть, { до: Date.now() + 3000, г });
  return г;
}
async function платаЗаСкорость(сеть, скорость) {
  const м = МНОЖИТЕЛЬ_СКОРОСТИ[скорость] || МНОЖИТЕЛЬ_СКОРОСТИ.fast;
  if (м === 10n) return {};
  const г = await данныеГаза(сеть);
  if (г.maxFeePerGas) {
    // Узлы L2 советуют чаевые около нуля — от нуля вдвое ничего не
    // прибавить, поэтому берём хотя бы 0,01 gwei.
    const база = г.maxPriorityFeePerGas && г.maxPriorityFeePerGas > 10_000_000n ? г.maxPriorityFeePerGas : 10_000_000n;
    const чаевые = (база * м) / 10n;
    return { maxPriorityFeePerGas: чаевые, maxFeePerGas: г.maxFeePerGas + чаевые };
  }
  // Цена газа без чаевых (BNB Chain): «Быстро» — в полтора раза выше,
  // «Молния» — в два с половиной.
  return г.gasPrice ? { gasPrice: (г.gasPrice * (10n + (м - 10n) / 2n)) / 10n } : {};
}

/* Номер транзакции (nonce) — свой учёт поверх узла. Узел помнит ответ на
   одинаковый запрос четверть секунды, и две сделки подряд получали один
   номер: вторая отбивалась «nonce too low». Номер теперь — больший из
   того, что говорит узел, и следующего за своим последним; выдаётся под
   очередью кошелька (api/_walletLock.js), так что быстрые нажатия идут
   друг за другом, а не друг в друга. */
const номераEVM = new Map(); // сеть:адрес -> { следующий, at }
async function номерEVM(п, сеть, адрес) {
  const узел = await п.getTransactionCount(адрес, "pending");
  const свой = номераEVM.get(`${сеть}:${String(адрес).toLowerCase()}`);
  return свой && Date.now() - свой.at < 120_000 ? Math.max(узел, свой.следующий) : узел;
}
function занятьНомерEVM(сеть, адрес, nonce) {
  номераEVM.set(`${сеть}:${String(адрес).toLowerCase()}`, { следующий: Number(nonce) + 1, at: Date.now() });
  if (номераEVM.size > 5000) номераEVM.clear();
}

/* Чек сделки — своим опросом, по скорости. Библиотека ждёт блок, опрашивая
   узел раз в четыре секунды: сделка, попавшая в блок BNB Chain за
   0,75 с, висела у человека ещё три. «Обычно» спрашивает раз в 1,5 с,
   «Быстро» — в 0,5 с, «Молния» — каждые 0,15 с. */
const ШАГ_ЧЕКА = { normal: 1500, fast: 500, turbo: 150 };
async function чекEVM(с, хеш, скорость) {
  const шаг = ШАГ_ЧЕКА[скорость] || 500;
  const до = Date.now() + 120_000;
  while (Date.now() < до) {
    const ответ = await fetch(с.rpc, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [хеш] }),
      signal: AbortSignal.timeout(8000),
    }).then((r) => r.json()).catch(() => null);
    const чек = ответ && ответ.result;
    if (чек && чек.blockNumber) return { status: Number(чек.status), blockNumber: Number(чек.blockNumber) };
    await new Promise((r) => setTimeout(r, шаг));
  }
  return null;
}

/* Газ на сделку — своей оценкой, вместе с ценой и номером. Библиотека
   оценивает газ уже после них, отдельным кругом к узлу, а узел изредка
   не отвечает на оценку вовсе: сделка висела до срока запроса и держала
   очередь кошелька. Здесь у оценки короткий срок по скорости, зависшую
   спрашиваем заново; отказ узла (сделка не пройдёт) не повторяем. Цена
   «не меньше» в оценке — ноль: путь исполнения тот же, а ждать цену ради
   оценки — лишний круг. Запас — пятая часть: оценка — по последнему
   блоку, а сделка ляжет в следующий. */
const СРОК_ОЦЕНКИ = { normal: 8000, fast: 4000, turbo: 2500 };
async function газСделкиEVM(с, { from, to, data, value = 0n }, скорость) {
  const срок = СРОК_ОЦЕНКИ[скорость] || 4000;
  let ошибка;
  for (let попытка = 0; попытка < 3; попытка++) {
    let ответ;
    try {
      ответ = await fetch(с.rpc, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_estimateGas", params: [{ from, to, data, value: "0x" + value.toString(16) }] }),
        signal: AbortSignal.timeout(срок),
      }).then((r) => r.json());
    } catch (e) {
      ошибка = e;
      continue;
    }
    if (ответ && ответ.result) return (BigInt(ответ.result) * 12n) / 10n;
    throw new Error((ответ && ответ.error && ответ.error.message) || "оценка газа не удалась");
  }
  throw ошибка;
}

/* «Молния» шлёт подписанную сделку ещё и в свои узлы (EVM_SEND_URLS_<СЕТЬ>
   через запятую): в блок попадает та копия, что дошла первой, номер у
   них один — дважды сделка не пройдёт. */
async function разослатьEVM(сеть, tx) {
  const адреса = String(process.env[`EVM_SEND_URLS_${сеть.toUpperCase()}`] || "").split(",").map((а) => а.trim()).filter(Boolean);
  if (!адреса.length) return;
  let сырой;
  try { сырой = (await ethersLib()).Transaction.from(tx).serialized; } catch { return; }
  for (const а of адреса) {
    fetch(а, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [сырой] }),
    }).catch(() => {});
  }
}

/* Наценка площадке за скорость (api/_speed.js) — отдельным переводом
   после сделки: в вызов фабрики её не вложить. Получатель — тот же, кому
   фабрика шлёт комиссию (feeRecipient), или EVM_FEE_ADDRESS. Перевод
   ждать не нужно: номер за ним закреплён, следующая сделка пойдёт после. */
const получателиНаценки = new Map();
async function взятьНаценку(сеть, с, w, ключОчереди, скорость) {
  const сколько = наценка(сеть, скорость);
  if (!(сколько > 0) || !с.фабрика) return;
  try {
    const { Contract, parseUnits } = await ethersLib();
    let кому = (process.env.EVM_FEE_ADDRESS || "").trim() || получателиНаценки.get(сеть);
    if (!кому) {
      кому = await new Contract(с.фабрика, ["function feeRecipient() view returns (address)"], await провайдер(сеть)).feeRecipient();
      получателиНаценки.set(сеть, кому);
    }
    if (!кому || /^0x0{40}$/i.test(кому)) return;
    const отпустить = await занятьПоОчереди(ключОчереди, { ждать: 30_000, предел: 6 });
    try {
      const nonce = await номерEVM(w.provider, сеть, w.address);
      const tx = await w.sendTransaction({ to: кому, value: вЕдиницы(parseUnits, сколько), gasLimit: 21000n, nonce });
      занятьНомерEVM(сеть, w.address, tx.nonce);
      // Наблюдатель блоков не примет её за вывод (api/_evmWatch.js).
      import("./_evmWatch.js").then(({ свойПереводEVM }) => свойПереводEVM(tx.hash)).catch(() => {});
    } finally {
      отпустить();
    }
  } catch (e) {
    console.warn("[wallet-evm] наценка не ушла:", (e && (e.shortMessage || e.message)) || e);
  }
}

/* Число монет — в мельчайшие единицы без хвоста двоичной дроби: 0.3
   через toFixed(18) превращалось в 0.299999999999999989, и перевод «0,3»
   уходил на пылинку меньше. Короткая запись числа в JS точна до нужных
   знаков; экспоненту (1e-7) расписываем дробью. */
function вЕдиницы(parseUnits, число) {
  const n = Number(число) || 0;
  let с = String(n);
  if (/e/i.test(с)) с = n.toFixed(18).replace(/0+$/, "").replace(/\.$/, "");
  const [ц, д = ""] = с.split(".");
  return parseUnits(д ? `${ц}.${д.slice(0, 18)}` : ц, 18);
}

function сетьИз(значение) {
  const с = String(значение || "").trim();
  return Object.prototype.hasOwnProperty.call(СЕТИ, с) ? с : null;
}
const адресОк = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s || ""));

export default async function handler(req, res) {
  const действие = String((req.query && req.query.action) || "");
  const набор = ключи();
  const db = admin();

  // Что включено: адрес кошелька есть всегда, когда есть ключ площадки,
  // а запуск — только в сетях, где развёрнута фабрика.
  if (действие === "enabled") {
    res.setHeader("Cache-Control", "public, max-age=60");
    // Виртуальный запас фабрики — из самого контракта: от него зависит
    // обещание «получишь столько-то» на экране запуска.
    const запасы = await виртуальныеЗапасы();
    return res.status(200).json({
      enabled: !!(db && набор),
      testnet: ТЕСТОВЫЕ,
      chains: Object.fromEntries(Object.entries(СЕТИ).map(([к, с]) => [к, { launch: !!с.фабрика, coin: с.монета, name: с.имя, explorer: с.обозреватель, virtual: запасы[к] || null }])),
    });
  }

  // Состояние кривой и котировки — открытые: их видит любой, кто смотрит
  // на токен, и ключ для них не нужен.
  if (действие === "curve" || действие === "quote") {
    const сеть = сетьИз(req.query.chain);
    const токен = String(req.query.token || "");
    if (!сеть || !адресОк(токен)) return res.status(400).json({ error: "bad_request" });
    try {
      if (действие === "curve") {
        res.setHeader("Cache-Control", "public, max-age=3");
        const st = await состояниеКривой(сеть, токен);
        return st ? res.status(200).json(st) : res.status(404).json({ error: "unknown" });
      }
      const с = СЕТИ[сеть];
      if (!с.фабрика) return res.status(404).json({ error: "no_factory" });
      const { Contract, parseUnits, formatUnits } = await ethersLib();
      const к = new Contract(с.фабрика, ABI_КРИВОЙ, await провайдер(сеть));
      const сумма = String(req.query.amount || "0");
      // На бирже котирует роутер: у закрытой кривой quoteBuy вернул бы ноль.
      const кривая = await к.curves(токен);
      if (кривая.graduated) {
        const роутер = new Contract(с.роутер, ABI_РОУТЕРА, await провайдер(сеть));
        const weth = await роутер.WETH();
        const продажа = String(req.query.side) === "sell";
        const вход = вЕдиницы(parseUnits, сумма);
        const [, out] = await роутер.getAmountsOut(вход, продажа ? [токен, weth] : [weth, токен]);
        return res.status(200).json({ out: Number(formatUnits(out, 18)), dex: true, ...(продажа ? null : { spent: Number(сумма) }) });
      }
      if (String(req.query.side) === "sell") {
        // «Всё» приходит дробным числом и при округлении может выйти на
        // пылинку больше проданного — контракт такое отвергает.
        let tokensIn = вЕдиницы(parseUnits, сумма);
        const c = await к.curves(токен);
        if (tokensIn > c.sold) tokensIn = c.sold;
        const out = await к.quoteSell(токен, tokensIn);
        return res.status(200).json({ out: Number(formatUnits(out, 18)) });
      }
      const [tokens, spent] = await к.quoteBuy(токен, parseUnits(сумма, 18));
      return res.status(200).json({ out: Number(formatUnits(tokens, 18)), spent: Number(formatUnits(spent, 18)) });
    } catch (e) {
      return res.status(502).json({ error: "rpc", detail: String((e && e.shortMessage) || (e && e.message) || e).slice(0, 160) });
    }
  }

  if (!db || !набор) return res.status(503).json({ error: "not_configured" });

  try {
    // Изнутри сервера (лимитная заявка, api/_limitWorker.js) человек уже
    // известен; снаружи метку не подделать — это символ (api/_внутри.js).
    const user = req[ВНУТРЕННИЙ_ВХОД] || await хозяин(req, db);
    if (!user) return res.status(401).json({ error: "unauthorized" });
    const строка = await кошелёк(db, user, набор);

    if (действие === "state") {
      res.setHeader("Cache-Control", "no-store");
      const свежее = String((req.query && req.query.fresh) || "") === "1";
      return res.status(200).json({ address: строка.address, chains: await остатки(строка.address, { свежее }) });
    }

    if (действие === "token-balance") {
      const сеть = сетьИз(req.query.chain);
      const токен = String(req.query.token || "");
      if (!сеть || !адресОк(токен)) return res.status(400).json({ error: "bad_request" });
      const { Contract, formatUnits } = await ethersLib();
      const b = await new Contract(токен, ABI_ТОКЕНА, await провайдер(сеть)).balanceOf(строка.address);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ token: Number(formatUnits(b, 18)), raw: b.toString() });
    }

    if (req.method !== "POST") return res.status(405).json({ error: "method_not_allowed" });
    const тело = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const сеть = сетьИз(тело.chain);
    if (!сеть) return res.status(400).json({ error: "bad_chain" });
    const с = СЕТИ[сеть];
    if (!с.фабрика && действие !== "withdraw") return res.status(400).json({ error: "launch_disabled" });
    const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || null;
    const ключЗапроса = String(тело.requestKey || "").slice(0, 64) || null;
    const { Contract, parseUnits, formatUnits } = await ethersLib();
    // Проскальзывание: от 0,5% до 20%, по умолчанию 5% — мемкоин на
    // кривой двигается быстро.
    const проск = BigInt(Math.max(50, Math.min(2000, Number(тело.slippageBps) || 500)));
    const скорость = скоростьИз(тело.speed);

    if (действие === "launch") {
      const имя = String(тело.name || "").trim().slice(0, 64);
      const тикер = String(тело.ticker || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
      const метаданные = String(тело.metadataUrl || "");
      const своё = `${SUPABASE_URL}/storage/v1/object/public/token-assets/${user.id}/`;
      if (!имя || !тикер) return res.status(400).json({ error: "bad_request" });
      if (метаданные && (!метаданные.startsWith(своё) || метаданные.length > 300)) return res.status(400).json({ error: "bad_metadata" });
      const покупка = Math.max(0, Number(тело.buyAmount) || 0);
      if (покупка > 1000) return res.status(400).json({ error: "bad_request" });

      const оп = await начать(db, user, { дело: "launch", сеть, сумма: покупка, ключЗапроса, ip });
      if (оп.повтор) return res.status(200).json({ ok: true, repeat: true, tx: оп.signature });

      const w = await подписант(строка, набор, user, сеть);
      const к = new Contract(с.фабрика, ABI_КРИВОЙ, w);
      const плата = await к.launchFee();
      const value = плата + вЕдиницы(parseUnits, покупка);
      const отпуститьЗапуск = await занятьПоОчереди(`evm:${user.id}:${сеть}`, { ждать: 30_000, предел: 4 });
      let tx;
      try {
        tx = await к.create(имя, тикер, метаданные, 0, { value, ...(await платаЗаСкорость(сеть, скорость)), nonce: await номерEVM(await провайдер(сеть), сеть, строка.address) });
        занятьНомерEVM(сеть, строка.address, tx.nonce);
      } catch (e) {
        await отменить(db, оп.id);
        throw e;
      } finally {
        отпуститьЗапуск();
      }
      const r = await tx.wait(1, 120_000);
      if (!r || r.status !== 1) throw new Error("запуск не прошёл");
      let токен = null;
      for (const l of r.logs) {
        try {
          const e = к.interface.parseLog(l);
          if (e && e.name === "Created") { токен = e.args.token; break; }
        } catch { /* чужой лог */ }
      }
      await завершить(db, оп.id, tx.hash);
      let куплено = 0;
      if (токен && покупка > 0) {
        const b = await new Contract(токен, ABI_ТОКЕНА, await провайдер(сеть)).balanceOf(строка.address);
        куплено = Number(formatUnits(b, 18));
      }
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ ok: true, token: токен, factory: с.фабрика, tx: tx.hash, wallet: строка.address, bought: куплено, testnet: ТЕСТОВЫЕ, explorer: с.обозреватель });
    }

    if (действие === "buy" || действие === "sell") {
      const токен = String(тело.token || "");
      const сумма = Number(тело.amount) || 0;
      if (!адресОк(токен) || !(сумма > 0)) return res.status(400).json({ error: "bad_request" });
      const w = await подписант(строка, набор, user, сеть);
      const к = new Contract(с.фабрика, ABI_КРИВОЙ, w);
      // «Молния» пишет журнал одновременно с чтением кривой: друг от друга
      // они не зависят, а отправка всё равно ждёт обоих.
      const [оп, кривая] = скорость === "turbo"
        ? await Promise.all([начать(db, user, { дело: действие, сеть, сумма, ключЗапроса, ip }), к.curves(токен)])
        : [await начать(db, user, { дело: действие, сеть, сумма, ключЗапроса, ip }), null];
      if (оп.повтор) return res.status(200).json({ ok: true, repeat: true, tx: оп.signature });
      // Отправка — под очередью кошелька и со своим номером (см. номерEVM).
      const ключОчереди = `evm:${user.id}:${сеть}`;
      let вышел, п, отпустить;
      try {
        [, , , вышел] = кривая || await к.curves(токен);
        п = await провайдер(сеть);
        отпустить = await занятьПоОчереди(ключОчереди, { ждать: 30_000, предел: 4 });
      } catch (e) {
        await отменить(db, оп.id);
        throw e;
      }
      let tx;
      try {
      if (вышел) {
        /* Кривая закрыта, токен на бирже: обмен через роутер V2. Срок —
           десять минут: дольше висящая сделка исполнилась бы по цене,
           которой человек уже не видел. */
        const роутер = new Contract(с.роутер, ABI_РОУТЕРА, w);
        const weth = await роутер.WETH();
        const срок = BigInt(Math.floor(Date.now() / 1000) + 600);
        const газ = await платаЗаСкорость(сеть, скорость);
        if (действие === "buy") {
          const value = вЕдиницы(parseUnits, сумма);
          const путь = [weth, токен];
          const [, ожидаем] = await роутер.getAmountsOut(value, путь);
          tx = await роутер.swapExactETHForTokensSupportingFeeOnTransferTokens((ожидаем * (10000n - проск)) / 10000n, путь, строка.address, срок, { value, ...газ, nonce: await номерEVM(п, сеть, строка.address) });
        } else {
          const tokensIn = тело.raw && /^\d+$/.test(String(тело.raw)) ? BigInt(тело.raw) : вЕдиницы(parseUnits, сумма);
          const путь = [токен, weth];
          const т = new Contract(токен, ABI_ТОКЕНА, w);
          // Разрешение роутеру — один раз и сразу на всё: второе
          // подтверждение на каждую продажу только удлиняло бы сделку.
          if ((await т.allowance(строка.address, с.роутер)) < tokensIn) {
            const одобр = await т.approve(с.роутер, (1n << 256n) - 1n, { ...газ, nonce: await номерEVM(п, сеть, строка.address) });
            занятьНомерEVM(сеть, строка.address, одобр.nonce);
            await чекEVM(с, одобр.hash, скорость);
          }
          const [, ожидаем] = await роутер.getAmountsOut(tokensIn, путь);
          tx = await роутер.swapExactTokensForETHSupportingFeeOnTransferTokens(tokensIn, (ожидаем * (10000n - проск)) / 10000n, путь, строка.address, срок, { ...газ, nonce: await номерEVM(п, сеть, строка.address) });
        }
      } else if (действие === "buy") {
        const value = вЕдиницы(parseUnits, сумма);
        const [[ожидаем], газ, nonce, gasLimit] = await Promise.all([
          к.quoteBuy(токен, value),
          платаЗаСкорость(сеть, скорость),
          номерEVM(п, сеть, строка.address),
          газСделкиEVM(с, { from: строка.address, to: с.фабрика, data: к.interface.encodeFunctionData("buy", [токен, 0n]), value }, скорость),
        ]);
        tx = await к.buy(токен, (ожидаем * (10000n - проск)) / 10000n, { value, ...газ, nonce, gasLimit });
      } else {
        // Продают в токенах; «всё» приходит точной строкой raw, чтобы
        // округление не оставило пылинку на кошельке.
        const tokensIn = тело.raw && /^\d+$/.test(String(тело.raw)) ? BigInt(тело.raw) : вЕдиницы(parseUnits, сумма);
        const [ожидаем, газ, nonce, gasLimit] = await Promise.all([
          к.quoteSell(токен, tokensIn),
          платаЗаСкорость(сеть, скорость),
          номерEVM(п, сеть, строка.address),
          газСделкиEVM(с, { from: строка.address, to: с.фабрика, data: к.interface.encodeFunctionData("sell", [токен, tokensIn, 0n]) }, скорость),
        ]);
        tx = await к.sell(токен, tokensIn, (ожидаем * (10000n - проск)) / 10000n, { ...газ, nonce, gasLimit });
      }
      занятьНомерEVM(сеть, строка.address, tx.nonce);
      } catch (e) {
        // Не ушла даже сделка (одобрение роутеру могло уйти — оно не трата).
        if (!tx) await отменить(db, оп.id);
        throw e;
      } finally {
        отпустить();
      }
      if (скорость === "turbo") разослатьEVM(сеть, tx);
      const r = await чекEVM(с, tx.hash, скорость);
      if (!r || r.status !== 1) throw new Error("сделка не прошла");
      await завершить(db, оп.id, tx.hash);
      // Наценка за скорость — после того, как сделка прошла: монетами
      // приложения, если человек так выбрал и их хватает, иначе переводом.
      const монет = await монетыЗаСкорость(db, user.id, скорость, тело.payCoins);
      if (монет > 0) списатьМонетыЗаСкорость(db, user.id, монет);
      else взятьНаценку(сеть, с, w, ключОчереди, скорость);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ ok: true, tx: tx.hash });
    }

    /* Перевод монеты сети на чужой адрес. Адрес сверяется по контрольной
       сумме (EIP-55): опечатка в смешанном регистре не уйдёт. На газ
       оставляем ровно столько, сколько сеть просит за простой перевод;
       «всё» — это остаток за вычетом этого газа. */
    if (действие === "withdraw") {
      const отказ = await нуженВторойКлюч(req, db, user);
      if (отказ) return res.status(403).json({ error: отказ });
      const { getAddress, parseUnits, formatUnits } = await ethersLib();
      /* Перевод человеку Mintly по нику — как в TON и Solana
         (api/_transfer.js): адрес — его кошелёк в приложении. */
      let человек = null;
      let названный = String(тело.address || "").trim();
      if (тело.toUser) {
        const { человекПоИд } = await import("./_transfer.js");
        человек = await человекПоИд(db, String(тело.toUser));
        if (!человек) return res.status(404).json({ error: "user_not_found" });
        if (человек.id === user.id) return res.status(400).json({ error: "self" });
        if (строка.payout_address) return res.status(400).json({ error: "payout_locked", payout: строка.payout_address });
        названный = (await кошелёк(db, { id: человек.id }, набор)).address;
      }
      let кому;
      try { кому = getAddress(названный); } catch { return res.status(400).json({ error: "bad_address" }); }
      // Привязанный адрес вывода главнее названного — как в TON и Solana.
      if (строка.payout_address && кому.toLowerCase() !== String(строка.payout_address).toLowerCase()) {
        return res.status(400).json({ error: "payout_locked", payout: строка.payout_address });
      }
      if (кому.toLowerCase() === String(строка.address).toLowerCase()) return res.status(400).json({ error: "same_address" });
      if (кому === "0x0000000000000000000000000000000000000000") return res.status(400).json({ error: "bad_address" });
      const п = await провайдер(сеть);
      const [есть, газ] = await Promise.all([п.getBalance(строка.address, "pending"), п.getFeeData()]);
      // Цена газа с запасом на скачок — одна и та же и в расчёте «всё»,
      // и в самой транзакции.
      const цена = ((газ.maxFeePerGas || газ.gasPrice || 0n) * 12n) / 10n;
      const наГаз = 21000n * цена;
      const всё = !!тело.all;
      const сумма = всё ? есть - наГаз : вЕдиницы(parseUnits, тело.amount || 0);
      if (!(сумма > 0n) || сумма + наГаз > есть) return res.status(400).json({ error: "bad_amount" });
      const оп = await начать(db, user, { дело: человек ? "transfer" : "withdraw", сеть, сумма: Number(formatUnits(сумма, 18)), адрес: кому, ключЗапроса, ip });
      if (оп.повтор) return res.status(200).json({ ok: true, repeat: true, tx: оп.signature });
      const w = await подписант(строка, набор, user, сеть);
      // Цену газа задаём сами — ту же, из которой посчитан запас: иначе
      // библиотека взяла бы свою, и «всё» упиралось в нехватку на газ.
      const плата = газ.maxFeePerGas
        ? { maxFeePerGas: цена, maxPriorityFeePerGas: газ.maxPriorityFeePerGas && газ.maxPriorityFeePerGas < цена ? газ.maxPriorityFeePerGas : цена }
        : { gasPrice: цена };
      // Под очередью кошелька и со своим номером — как у сделок (номерEVM):
      // наценка прошлой сделки могла ещё не дойти до узла.
      const отпуститьВывод = await занятьПоОчереди(`evm:${user.id}:${сеть}`, { ждать: 30_000, предел: 4 });
      let tx;
      try {
        tx = await w.sendTransaction({ to: кому, value: сумма, gasLimit: 21000n, ...плата, nonce: await номерEVM(п, сеть, строка.address) });
        занятьНомерEVM(сеть, строка.address, tx.nonce);
      } catch (e) {
        await отменить(db, оп.id);
        throw e;
      } finally {
        отпуститьВывод();
      }
      // Перевод записывает сам обработчик — наблюдатель блоков второй раз
      // его не кладёт (api/_evmWatch.js).
      import("./_evmWatch.js").then(({ свойПереводEVM }) => свойПереводEVM(tx.hash)).catch(() => {});
      // Ждём подтверждения, как у сделок: иначе следующий перевод считал
      // бы остаток без этого и упирался в нехватку.
      const r = await tx.wait(1, 120_000);
      if (!r || r.status !== 1) throw new Error("перевод не прошёл");
      await завершить(db, оп.id, tx.hash);
      if (человек) {
        const { записатьПолучение, сообщитьПолучателю } = await import("./_transfer.js");
        const ушло = Number(formatUnits(сумма, 18));
        await записатьПолучение(db, { получатель: человек.id, сеть, сумма: ушло, откуда: строка.address, подпись: tx.hash, ключ: `in:${String(tx.hash).toLowerCase()}` });
        const { data: я } = await db.from("profiles").select("nickname").eq("id", user.id).maybeSingle();
        сообщитьПолучателю(db, человек.id, { отКого: (я && я.nickname) || "?", сумма: ушло, монета: с.монета });
      }
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ ok: true, tx: tx.hash, sent: Number(formatUnits(сумма, 18)), signature: tx.hash });
    }

    return res.status(400).json({ error: "bad_action" });
  } catch (e) {
    const код = e && e.код ? e.код : 500;
    const текст = String((e && e.shortMessage) || (e && e.message) || e);
    if (process.env.EVM_DEBUG) console.warn("[wallet-evm]", текст, e && e.info && JSON.stringify(e.info).slice(0, 400));
    // Нехватка монеты на газ — частая и понятная причина: говорим прямо.
    if (/insufficient funds/i.test(текст)) return res.status(400).json({ error: "not_enough" });
    return res.status(код).json({ error: код === 429 ? "rate_limited" : "failed", detail: текст.slice(0, 200) });
  }
}
