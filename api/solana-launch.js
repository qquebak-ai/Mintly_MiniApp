/* Запуск и торговля токеном на своей кривой в Solana.
 *
 * Зачем через сервер. Транзакция здесь непростая: создать счёт токена,
 * записать метаданные Metaplex, передать право выпуска кривой и завести
 * саму кривую — пять инструкций подряд, часть из которых требует знания
 * адресов программ и точной раскладки байтов. Собирать это в браузере
 * значит тащить туда полкилобайта библиотек и держать там же ключи
 * площадки. Поэтому сервер собирает готовую транзакцию, а подписывает её
 * человек в своём кошельке — приватных ключей мы по-прежнему не видим.
 *
 * Единственный ключ, который рождается здесь, — одноразовая пара самого
 * токена: она нужна ровно на одну подпись при создании счёта и после
 * этого не значит ничего, потому что право выпуска сразу уходит кривой.
 *
 * Переменные окружения:
 *   SOLANA_CURVE_PROGRAM — адрес развёрнутой программы кривой. Пока не
 *                          задан, запуск в Solana выключен целиком.
 *   SOLANA_FEE_ACCOUNT   — кошелёк площадки: туда идёт комиссия сделок.
 *   SOLANA_LIQUIDITY     — куда уходит ликвидность после закрытия кривой.
 *   SOLANA_LIQUIDITY_KEY — ключ этого кошелька (JSON-массив байтов). С ним
 *                          сервер сам заводит пул на Raydium после закрытия
 *                          (api/solana-migrate.js), и адрес берётся из ключа.
 *   SOLANA_RPC           — узел сети.
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY — для метаданных токена.
 */

import { createClient } from "@supabase/supabase-js";

/* Библиотеки Solana подтягиваются в момент, когда действительно нужны.
   Так функция отвечает на «включён ли запуск» и на метаданные, не
   разворачивая мегабайт кода, а если какая-то из библиотек не встала —
   ошибка приходит в ответе, а не роняет вызов целиком. */
let PublicKey, Connection, Keypair, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram;
let MINT_SIZE, TOKEN_PROGRAM_ID, AuthorityType;
let createAssociatedTokenAccountIdempotentInstruction, createInitializeMint2Instruction;
let createSetAuthorityInstruction, getAssociatedTokenAddressSync, getMinimumBalanceForRentExemptMint;

async function библиотеки() {
  if (PublicKey) return;
  const [web3, spl] = await Promise.all([
    import("@solana/web3.js"),
    import("@solana/spl-token"),
  ]);
  ({ PublicKey, Connection, Keypair, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } = web3);
  ({
    MINT_SIZE, TOKEN_PROGRAM_ID, AuthorityType,
    createAssociatedTokenAccountIdempotentInstruction,
    createInitializeMint2Instruction,
    createSetAuthorityInstruction,
    getAssociatedTokenAddressSync,
    getMinimumBalanceForRentExemptMint,
  } = spl);
}

const RPC = process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com";
// Какая это сеть — видно по узлу. Нужно, чтобы не брать комиссию там,
// где монеты игрушечные.
const СЕТЬ_SOL = /devnet/.test(RPC) ? "devnet" : /testnet/.test(RPC) ? "testnet" : "mainnet";
const PROGRAM = (process.env.SOLANA_CURVE_PROGRAM || "").trim();
const FEE_ACCOUNT = (process.env.SOLANA_FEE_ACCOUNT || "").trim();
const LIQUIDITY_ЗАДАН = (process.env.SOLANA_LIQUIDITY || FEE_ACCOUNT || "").trim();
/* Ключ кошелька ликвидности — если он есть, кривые новых токенов отдают
   ликвидность именно ему: только его сервер может подписать заведение
   пула на бирже. Без ключа — прежний адрес, и пул заводят руками. */
export function ключЛиквидности() {
  const сырой = String(process.env.SOLANA_LIQUIDITY_KEY || "").trim();
  if (!сырой || !Keypair) return null;
  try { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(сырой))); } catch { return null; }
}
export const адресЛиквидности = () => {
  const к = ключЛиквидности();
  return к ? к.publicKey.toBase58() : LIQUIDITY_ЗАДАН;
};
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const METADATA_ADDRESS = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";

// Разрядность токена. Шесть знаков — то же, что у большинства мемкоинов
// сети: девять дают числа, которые не помещаются в u64 при миллиардной
// эмиссии.
const DECIMALS = 6;
const ЕДИНИЦА = 10 ** DECIMALS;
const LAMPORTS = 1_000_000_000;

/* Параметры кривой — как у pump.fun, по которому и мерит рынок Axiom:
   виртуальный запас 30 SOL и 1,073 млрд токенов, на кривой продаётся
   793,1 млн, и к этому моменту собрано ровно 85 SOL — это и есть выход на
   биржу. Остаток выпуска (206,9 млн) вместе с собранными SOL уходит в
   пул, и цена пула совпадает с последней ценой кривой: произведение
   резервов постоянно, поэтому (30 + 85) / (1073 − 793,1) млн равно
   85 / 206,9 млн. Капитализация на выходе — около 410 SOL.

   В продаже стоит 800 млн, а не 793,1: порог берётся покупкой, которая
   его переваливает, и без запаса она упиралась бы в «столько токенов
   на кривой нет». Под пару отложено 200 млн — с непроданным остатком
   запаса это те же 206,9 млн.

   Порог — 35 SOL (у pump.fun 85: там до биржи доходит один токен из
   сотни, здесь порог ниже, чтобы выход был достижим). В devnet всё то
   же, что в mainnet, — и запас, и порог.
   Параметры пишутся в кривую при запуске: у токенов, запущенных раньше,
   остаётся их прежний порог. */
const МАСШТАБ_КРИВОЙ = 1;
export const КРИВАЯ = {
  // Запас — 30/85 порога, как у pump.fun (30 SOL на 85): форма кривой
  // та же, и цена пула после выхода совпадает с последней ценой кривой.
  virtualSol: Math.round(35 * (30 / 85) * LAMPORTS),
  virtualTokens: 1_073_000_000 * ЕДИНИЦА,
  tokensForSale: 800_000_000 * ЕДИНИЦА,
  graduationSol: Math.round(35 * МАСШТАБ_КРИВОЙ * LAMPORTS),
  /* Один процент с каждой сделки — столько же берёт pump.fun. Комиссия
     уходит на кошелёк площадки отдельным переводом и в резерв кривой не
     попадает, поэтому цену она не искажает: порог по-прежнему берётся
     85 монетами, просто вложить придётся примерно на процент больше.
     Ставка записывается в кривую при создании и задним числом не
     меняется — у токенов, запущенных при нулевой комиссии, она нулевой
     и останется. В devnet комиссии нет вовсе: там торгуют игрушечными
     монетами, и процент с них только мешает сверять расчёты. */
  // Площадка комиссию не берёт ни в одной сети.
  feeBps: 0,
  // Запас под пару на бирже. Кривая выпускает его при закрытии вместе с
  // непроданным остатком: собранные монеты и эти токены и становятся
  // ликвидностью. Размер не произвольный — он и выравнивает цену пула с
  // последней ценой кривой (см. расчёт выше).
  liquidityTokens: 200_000_000 * ЕДИНИЦА,
};

// Адрес в Solana — base58 длиной 32–44 символа. Проверка без библиотеки:
// она нужна и до её загрузки, когда спрашивают всего лишь «включён ли
// запуск».
const адресОк = (s) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

// Без адреса комиссии запуск падал уже на сборке сделки — «включено» в
// интерфейсе, а нажать нельзя. Поэтому оба адреса проверяем разом.
const запускВключён = () => адресОк(PROGRAM) && адресОк(FEE_ACCOUNT);

function программа() {
  if (!запускВключён()) return null;
  return new PublicKey(PROGRAM);
}

function кривуюДля(mint, programId) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("curve"), mint.toBuffer()],
    programId,
  )[0];
}

function метаПрограмма() {
  return new PublicKey(METADATA_ADDRESS);
}

function метаданныеДля(mint) {
  const мета = метаПрограмма();
  return PublicKey.findProgramAddressSync(
    [Buffer.from("metadata"), мета.toBuffer(), mint.toBuffer()],
    мета,
  )[0];
}

/* --- Раскладка байтов ------------------------------------------------
   Программа читает инструкции борщом: первый байт — номер варианта,
   дальше поля в порядке объявления. Собираем вручную: ради четырёх
   инструкций тянуть клиент Anchor незачем. */

function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(Math.trunc(n)));
  return b;
}

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}

function строка(s) {
  const тело = Buffer.from(String(s), "utf8");
  const длина = Buffer.alloc(4);
  длина.writeUInt32LE(тело.length);
  return Buffer.concat([длина, тело]);
}

function инструкцияИнициализации(destination) {
  return Buffer.concat([
    Buffer.from([0]),
    u64(КРИВАЯ.virtualSol),
    u64(КРИВАЯ.virtualTokens),
    u64(КРИВАЯ.tokensForSale),
    u64(КРИВАЯ.graduationSol),
    u16(КРИВАЯ.feeBps),
    destination.toBuffer(),
    u64(КРИВАЯ.liquidityTokens),
  ]);
}

const инструкцияПокупки = (sol, минимум) =>
  Buffer.concat([Buffer.from([1]), u64(sol), u64(минимум)]);

const инструкцияПродажи = (токены, минимум) =>
  Buffer.concat([Buffer.from([2]), u64(токены), u64(минимум)]);

/* Метаданные Metaplex. Формат CreateMetadataAccountV3: номер инструкции,
   имя, тикер, ссылка на описание, роялти, три необязательных поля и
   признак изменяемости. Изменяемость выключаем — иначе создатель мог бы
   подменить имя и картинку уже купленного людьми токена. */
function инструкцияМетаданных({ mint, payer, name, symbol, uri }) {
  const data = Buffer.concat([
    Buffer.from([33]),
    строка(name.slice(0, 32)),
    строка(symbol.slice(0, 10)),
    строка(uri.slice(0, 200)),
    u16(0),
    Buffer.from([0]), // creators: нет
    Buffer.from([0]), // collection: нет
    Buffer.from([0]), // uses: нет
    Buffer.from([0]), // isMutable: нет
    Buffer.from([0]), // collectionDetails: нет
  ]);
  return new TransactionInstruction({
    programId: метаПрограмма(),
    keys: [
      { pubkey: метаданныеДля(mint), isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: payer, isSigner: true, isWritable: false },  // право выпуска ещё у создателя
      { pubkey: payer, isSigner: true, isWritable: true },   // и он же платит
      { pubkey: payer, isSigner: false, isWritable: false }, // и он же владелец записи
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/* --- Сборка транзакций ---------------------------------------------- */

/* Свежий блок — с памятью.
 *
 * Раньше каждая сделка начиналась с похода к узлу за блоком, да ещё за
 * окончательным: тот отстаёт секунд на десять, а ответ стоил полного
 * круга по сети. Здесь блок берётся подтверждённый и живёт две секунды:
 * за это время он не устаревает, а сделки, идущие одна за другой, уходят
 * в сеть без лишнего ожидания. Пока ответ в пути, все ждут его один, а
 * не заводят по своему запросу. */
let блокПамять = { hash: null, ts: 0, вПути: null };
const БЛОК_ЖИВЁТ_МС = 2000;

/* Тёплый блок. Пока в приложении идут сделки (последнее обращение —
   меньше минуты назад), блок обновляется сам раз в полторы секунды, и
   сделка берёт его из памяти, не дожидаясь узла вовсе. Минута тишины —
   обновление останавливается: публичный узел не любит лишних вопросов. */
let последнееОбращение = 0;
let тёплыйТаймер = null;
export function прогретьБлок() {
  последнееОбращение = Date.now();
  if (тёплыйТаймер || !Connection) return;
  const connection = new Connection(RPC, "confirmed");
  const освежить = () => {
    блокПамять.ts = 0;
    свежийБлок(connection, true).catch(() => {});
  };
  освежить();
  тёплыйТаймер = setInterval(() => {
    if (Date.now() - последнееОбращение > 60000) { clearInterval(тёплыйТаймер); тёплыйТаймер = null; return; }
    освежить();
  }, 1500);
}

async function свежийБлок(connection, изПрогрева = false) {
  if (!изПрогрева) прогретьБлок();
  if (блокПамять.hash && Date.now() - блокПамять.ts < БЛОК_ЖИВЁТ_МС) return блокПамять.hash;
  if (!блокПамять.вПути) {
    блокПамять.вПути = connection.getLatestBlockhash("confirmed")
      .then(({ blockhash }) => {
        блокПамять = { hash: blockhash, ts: Date.now(), вПути: null };
        return blockhash;
      })
      .catch((err) => {
        блокПамять.вПути = null;
        // Прошлый блок ещё может быть жив — лучше он, чем отказ.
        if (блокПамять.hash) return блокПамять.hash;
        throw err;
      });
  }
  return блокПамять.вПути;
}

/* Плата за очередь. В Solana сделки разбираются по цене за единицу
   вычислений: без неё транзакция ждёт общей очереди, с ней — уходит в
   ближайший блок. Считаные доли цента за сделку. */
/* Приоритетная надбавка сети. Шестьдесят тысяч микролямпортов за единицу
   были взяты с запасом под загруженную сеть; на деле сделка проходит и с
   двадцатью, а платит за надбавку человек. Двадцать тысяч на двести
   двадцать тысяч единиц — это четыре тысячных цента. */
/* Надбавка за место в блоке. При 220 тысячах единиц сотня микролямпортов
   за единицу — это 0,00002 SOL, сотая доля цента: платить меньше ради
   такой экономии не стоит, а разница во времени включения в блок на
   загруженной сети — секунды. */
const ЦЕНА_ЕДИНИЦЫ = Number(process.env.SOLANA_PRIORITY_FEE || 100000); // микролямпорты
export const ЕДИНИЦ_НА_СДЕЛКУ = 220000;
/* Запуск делает шесть дел одной транзакцией — счёт токена, выпуск,
   метаданные, передача права выпуска, кривая и стартовая покупка, —
   поэтому предел вычислений у него свой, повыше. */
const ЕДИНИЦ_НА_ЗАПУСК = 420000;

/* Аренда счёта токена. Величина зависит только от размера счёта и
   меняется раз в эпоху: спрашивать её на каждый запуск — лишний круг к
   узлу перед тем, как человек увидит свой токен. */
let арендаМинтаПамять = { сумма: 0, ts: 0 };
const АРЕНДА_ЖИВЁТ_МС = 10 * 60 * 1000;
async function арендаМинта(connection) {
  if (арендаМинтаПамять.сумма > 0 && Date.now() - арендаМинтаПамять.ts < АРЕНДА_ЖИВЁТ_МС) {
    return арендаМинтаПамять.сумма;
  }
  const сумма = await getMinimumBalanceForRentExemptMint(connection);
  арендаМинтаПамять = { сумма, ts: Date.now() };
  return сумма;
}

function приоритет(tx, единиц = ЕДИНИЦ_НА_СДЕЛКУ, цена = ЦЕНА_ЕДИНИЦЫ) {
  if (!ComputeBudgetProgram) return;
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: единиц }));
  if (цена > 0) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: цена }));
}

/* Скорость сделки — как у терминалов (Axiom и подобных): человек сам
   выбирает, сколько доплатить за место в ближайшем блоке. «Обычно» —
   прежняя надбавка; «Быстро» и «Молния» поднимают её и добавляют чаевые
   Jito: тогда сделку пропускает в блок валидатор Jito, минуя общую
   очередь, и она попадает в следующий слот — около 0,4 с. Чаевые —
   обычный перевод на один из счетов Jito, платит покупатель. */
export const СКОРОСТИ = {
  normal: { цена: ЦЕНА_ЕДИНИЦЫ, чаевые: 0 },
  fast: { цена: 500000, чаевые: 0.0001 },
  turbo: { цена: 2000000, чаевые: 0.001 },
};
const СЧЕТА_JITO = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5", "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY", "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh", "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL", "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];
// Jito есть только в основной сети: в тестовых чаевые некому принимать.
export const ОСНОВНАЯ_СЕТЬ = !/devnet|testnet/.test(RPC);
function чаевыеJito(tx, payer, sol) {
  if (!ОСНОВНАЯ_СЕТЬ || !(sol > 0)) return;
  const счёт = new PublicKey(СЧЕТА_JITO[Math.floor(Math.random() * СЧЕТА_JITO.length)]);
  tx.add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: счёт, lamports: Math.round(sol * LAMPORTS) }));
}

function вBase64(tx) {
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
}

/* Запуск: один вызов кошелька создаёт токен, записывает метаданные,
   отдаёт право выпуска кривой и заводит саму кривую. Порядок важен:
   метаданные требуют подписи того, у кого право выпуска, поэтому оно
   уходит кривой уже после их записи. */
export async function собратьЗапуск({ wallet, name, symbol, base, buySol, скорость = "normal" }) {
  const темп = СКОРОСТИ[скорость] || СКОРОСТИ.normal;
  await библиотеки();
  const programId = программа();
  if (!programId) throw new Error("программа кривой не развёрнута");
  if (!адресОк(wallet)) throw new Error("плохой адрес кошелька");
  if (!FEE_ACCOUNT || !адресОк(FEE_ACCOUNT)) throw new Error("не задан кошелёк комиссии");
  const LIQUIDITY = адресЛиквидности();
  if (!LIQUIDITY || !адресОк(LIQUIDITY)) throw new Error("не задан получатель ликвидности");

  const connection = new Connection(RPC, "confirmed");
  const payer = new PublicKey(wallet);
  const mintPair = Keypair.generate();
  const mint = mintPair.publicKey;
  const curve = кривуюДля(mint, programId);
  const feeWallet = new PublicKey(FEE_ACCOUNT);
  const destination = new PublicKey(LIQUIDITY);

  // Ссылка на описание указывает сюда же: имя и картинку кошельки
  // прочитают у нас, а адрес токена известен только после генерации его
  // пары ключей — поэтому ссылка собирается здесь, а не в браузере.
  const uri = `${base}/api/solana-launch?action=meta&mint=${mint.toBase58()}`;

  /* Аренда и свежий блок — два разных вопроса к узлу, и задавать их по
     очереди значит ждать два круга подряд перед каждым запуском.
     Спрашиваем разом; аренда к тому же меняется раз в эпоху, поэтому
     живёт в памяти и обычно не спрашивается вовсе. */
  const [аренда, блок] = await Promise.all([
    арендаМинта(connection),
    свежийБлок(connection),
  ]);
  const tx = new Transaction();

  /* Место в блоке — за надбавку, как и у сделок. Без неё запуск ждал
     общей очереди: в загруженной сети это лишние секунды между нажатием
     и токеном в сети, а платит за них создатель доли цента. */
  приоритет(tx, ЕДИНИЦ_НА_ЗАПУСК, темп.цена);

  tx.add(SystemProgram.createAccount({
    fromPubkey: payer,
    newAccountPubkey: mint,
    lamports: аренда,
    space: MINT_SIZE,
    programId: TOKEN_PROGRAM_ID,
  }));
  // Заморозки нет вовсе: с ней создатель мог бы запереть токены
  // покупателей, и продать их обратно кривой стало бы нельзя.
  tx.add(createInitializeMint2Instruction(mint, DECIMALS, payer, null, TOKEN_PROGRAM_ID));
  tx.add(инструкцияМетаданных({ mint, payer, name, symbol, uri }));
  tx.add(createSetAuthorityInstruction(mint, payer, AuthorityType.MintTokens, curve, [], TOKEN_PROGRAM_ID));

  tx.add(new TransactionInstruction({
    programId,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: curve, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: feeWallet, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: инструкцияИнициализации(destination),
  }));

  // Стартовая покупка создателя — той же транзакцией: иначе между
  // запуском и первой покупкой успевает влезть чужой бот.
  const лямпорты = Math.round(Number(buySol || 0) * LAMPORTS);
  if (лямпорты > 0) {
    const ata = getAssociatedTokenAddressSync(mint, payer);
    tx.add(createAssociatedTokenAccountIdempotentInstruction(payer, ata, payer, mint));
    tx.add(new TransactionInstruction({
      programId,
      keys: [
        { pubkey: payer, isSigner: true, isWritable: true },
        { pubkey: curve, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: true },
        { pubkey: ata, isSigner: false, isWritable: true },
        { pubkey: feeWallet, isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: инструкцияПокупки(лямпорты, 0),
    }));
  }

  // Тот же выбор скорости, что у сделок: с чаевыми Jito запуск со
  // стартовой покупкой попадает в ближайший слот раньше снайперов.
  чаевыеJito(tx, payer, темп.чаевые);
  tx.feePayer = payer;
  tx.recentBlockhash = блок;
  // Счёт токена подписывает себя сам — это единственное, для чего нужна
  // его пара ключей. Кошелёк добавит свою подпись поверх.
  tx.partialSign(mintPair);

  return {
    transaction: вBase64(tx),
    mint: mint.toBase58(),
    curve: curve.toBase58(),
    decimals: DECIMALS,
  };
}

/* Поля кривой из её счёта. Раскладка та же, что в программе: читают её
   и состояние наружу, и расчёт предела продажи. */
export function поляКривой(d) {
  if (!d || d.length < 160) return null;
  let p = 0;
  const версия = d.readUInt8(p); p += 1;
  p += 1; // bump
  const закрыта = d.readUInt8(p) === 1; p += 1;
  p += 32 * 3; // mint, creator, fee_wallet
  const destination = d.subarray(p, p + 32); p += 32;
  const virtualSol = Number(d.readBigUInt64LE(p)); p += 8;
  const virtualTokens = Number(d.readBigUInt64LE(p)); p += 8;
  const tokensForSale = Number(d.readBigUInt64LE(p)); p += 8;
  const graduationSol = Number(d.readBigUInt64LE(p)); p += 8;
  const feeBps = d.readUInt16LE(p); p += 2;
  const realSol = Number(d.readBigUInt64LE(p)); p += 8;
  const tokensSold = Number(d.readBigUInt64LE(p));
  return { версия, закрыта, virtualSol, virtualTokens, tokensForSale, graduationSol, feeBps, realSol, tokensSold, destination: Buffer.from(destination) };
}

/* Сколько токенов кривая способна выкупить прямо сейчас.
 *
 * Программа считает выплату из своего же инварианта и деление округляет
 * вниз — из-за этого выплата за «все свои токены» выходит на лямпорт-два
 * больше, чем кривая на самом деле собрала. Проверка «нет столько монет»
 * в программе строгая, и вся продажа отбивалась: окно закрывалось,
 * история писала продажу, а в сети ничего не происходило.
 *
 * Здесь считается ровно тот же инвариант и находится наибольшее
 * количество, при котором выплата не превысит запас кривой:
 * из k / (vТокены − продано + сколько) ≥ vSol + собрано − запас следует
 * сколько ≤ k / порог − (vТокены − продано). Разница с «продать всё» —
 * единицы шестого знака, человеку её не видно.
 */
// Аренда зависит только от размера счёта и меняется раз в эпоху сети —
// спрашивать её на каждую продажу значит добавлять круг к узлу впустую.
const арендаКеш = new Map();
async function арендаЗа(connection, размер) {
  if (арендаКеш.has(размер)) return арендаКеш.get(размер);
  const сумма = await connection.getMinimumBalanceForRentExemption(размер);
  арендаКеш.set(размер, сумма);
  return сумма;
}

async function пределПродажи(connection, curve) {
  const info = await connection.getAccountInfo(curve);
  const с = info && поляКривой(info.data);
  if (!с) return null;

  const аренда = await арендаЗа(connection, info.data.length);
  const свободно = Math.max(0, info.lamports - аренда);
  const запас = BigInt(Math.min(с.realSol, свободно));

  const vSol = BigInt(с.virtualSol);
  const vТокены = BigInt(с.virtualTokens);
  const собрано = BigInt(с.realSol);
  const продано = BigInt(с.tokensSold);
  if (продано <= 0n) return { предел: 0, кривая: с };

  const k = (vSol + собрано) * (vТокены - продано);
  const порог = vSol + собрано - запас;
  if (порог <= 0n) return { предел: Number(продано), кривая: с };

  const предел = k / порог - (vТокены - продано);
  if (предел <= 0n) return { предел: 0, кривая: с };
  return { предел: Number(предел > продано ? продано : предел), кривая: с };
}

/* Сколько монет вернёт продажа этих единиц — теми же действиями, что и
   программа: выплата по инварианту, минус комиссия площадки.
   Нужно не кривой, а истории: раньше в неё писалась оценка из окна, и
   продажа купленного за 10 SOL значилась ровно десяткой, хотя вернулось
   9,9 — комиссия и движение цены по пути в сумме не попадали. */
function выплатаЗа(кривая, единиц) {
  if (!кривая || !(единиц > 0)) return null;
  const монеты = BigInt(кривая.virtualSol) + BigInt(кривая.realSol);
  const токены = BigInt(кривая.virtualTokens) - BigInt(кривая.tokensSold);
  const сколько = BigInt(Math.floor(единиц));
  if (токены <= 0n || сколько <= 0n) return null;
  const выплата = монеты - (монеты * токены) / (токены + сколько);
  const сбор = (выплата * BigInt(кривая.feeBps || 0)) / 10000n;
  const продавцу = выплата - сбор;
  return продавцу > 0n ? Number(продавцу) / LAMPORTS : 0;
}

/* Ставка кривой по mint. В потоке её нет (там только резервы), а для
   сборки «Молнии» без похода в сеть она нужна — запоминаем её всякий
   раз, когда счёт кривой прочитан целиком. Ставка задаётся при запуске и
   дальше не меняется. */
const ставкиКривых = new Map();
export function ставкаКривой(mint) {
  return ставкиКривых.has(mint) ? ставкиКривых.get(mint) : null;
}

// Сколько токенов даст кривая за сумму в SOL — та же формула x·y = k.
// Поля — прочитанный счёт кривой или готовое состояние из потока.
async function получуЗа(инфоОбещание, sol, mint = null) {
  const info = await инфоОбещание;
  const с = info && (info.data ? поляКривой(info.data) : info);
  if (с && info.data && mint) ставкиКривых.set(mint, с.feeBps || 0);
  if (!с || !(sol > 0)) return null;
  const вход = BigInt(Math.round(sol * LAMPORTS * (1 - (с.feeBps || 0) / 10000)));
  const монеты = BigInt(с.virtualSol) + BigInt(с.realSol);
  const токены = BigInt(с.virtualTokens) - BigInt(с.tokensSold);
  if (вход <= 0n || токены <= 0n) return null;
  const выдача = токены - (монеты * токены) / (монеты + вход);
  return выдача > 0n ? Number(выдача) / ЕДИНИЦА : null;
}

/* Покупка и продажа на уже заведённой кривой.
   наценка — SOL площадке за скорость (api/_speed.js): уходит переводом
   на счёт комиссии в той же транзакции. готоваяКривая — состояние из
   потока для «Молнии»: покупке тогда не нужен свой круг к узлу. */
export async function собратьСделку({ wallet, mint, продажа, amount, minOut, скорость = "normal", slippageBps = 500, наценка = 0, готоваяКривая = null }) {
  const темп = СКОРОСТИ[скорость] || СКОРОСТИ.normal;
  await библиотеки();
  const programId = программа();
  if (!programId) throw new Error("программа кривой не развёрнута");
  if (!адресОк(wallet) || !адресОк(mint)) throw new Error("плохой адрес");

  const connection = new Connection(RPC, "confirmed");
  const payer = new PublicKey(wallet);
  const mintKey = new PublicKey(mint);
  const curve = кривуюДля(mintKey, programId);
  const feeWallet = new PublicKey(FEE_ACCOUNT);
  const ata = getAssociatedTokenAddressSync(mintKey, payer);

  /* Блок берём сразу, вместе с остальным: он нужен в любом случае, а
     ждать его после всех проверок — лишний круг к узлу на каждой сделке. */
  const блок = свежийБлок(connection);
  /* Для покупки заодно читаем кривую: сколько токенов придёт, приложение
     пишет в историю. Раньше в ответ уходила сумма в SOL под именем
     tokens, и покупка значилась как «1 токен за 1 SOL». */
  const ставка = ставкаКривой(mint);
  const кривуюДляПокупки = продажа ? null
    : готоваяКривая && ставка != null ? Promise.resolve({ ...готоваяКривая, feeBps: ставка })
      : connection.getAccountInfo(curve).catch(() => null);

  let единиц = Math.round(Number(amount) * ЕДИНИЦА);
  let выплата = null;
  if (продажа) {
    /* Сколько на счету на самом деле — в тех же мельчайших единицах, что
       уйдут в инструкцию. Число штук приходит дробным, и «продать всё»
       после умножения давало единицу-другую сверх остатка: сжигание
       отбивалось, а человек видел закрытое окно и запись в истории.

       Оба вопроса — остаток счёта и предел кривой — идут разом: они друг
       от друга не зависят, а по очереди это два круга к узлу подряд. */
    const [остаток, расчёт] = await Promise.all([
      connection.getTokenAccountBalance(ata).catch(() => null),
      пределПродажи(connection, curve),
    ]);
    const есть = остаток && остаток.value ? Number(остаток.value.amount) : null;
    if (есть != null && единиц > есть) единиц = есть;
    if (расчёт && расчёт.предел != null && единиц > расчёт.предел) единиц = расчёт.предел;
    if (!(единиц > 0)) throw new Error("продавать нечего");
    выплата = выплатаЗа(расчёт && расчёт.кривая, единиц);
    if (расчёт && расчёт.кривая) ставкиКривых.set(mint, расчёт.кривая.feeBps || 0);
  }

  /* Защита от проскальзывания — всегда. Раньше нижняя граница была
     нулём, если её не прислало приложение (а оно не присылало): в боевой
     сети такую сделку бот «зажимает» с двух сторон — покупает перед ней
     и продаёт сразу после, — и человек получает в разы меньше. Теперь
     граница считается здесь, по самой кривой: ожидаемое минус допуск. */
  const допуск = Math.max(50, Math.min(5000, Math.round(Number(slippageBps) || 500)));
  const ожидаем = продажа ? выплата : await получуЗа(кривуюДляПокупки, Number(amount), mint);
  const снизу = Number(ожидаем) > 0 ? Number(ожидаем) * (1 - допуск / 10000) : 0;
  const границаВыхода = Math.max(Number(minOut) || 0, снизу);

  const tx = new Transaction();
  приоритет(tx, ЕДИНИЦ_НА_СДЕЛКУ, темп.цена);
  if (!продажа) {
    tx.add(createAssociatedTokenAccountIdempotentInstruction(payer, ata, payer, mintKey));
  }
  tx.add(new TransactionInstruction({
    programId,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: curve, isSigner: false, isWritable: true },
      { pubkey: mintKey, isSigner: false, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: feeWallet, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ...(продажа ? [] : [{ pubkey: SystemProgram.programId, isSigner: false, isWritable: false }]),
    ],
    data: продажа
      ? инструкцияПродажи(единиц, Math.floor(границаВыхода * LAMPORTS))
      : инструкцияПокупки(Math.round(Number(amount) * LAMPORTS), Math.floor(границаВыхода * ЕДИНИЦА)),
  }));

  чаевыеJito(tx, payer, темп.чаевые);
  // Наценка площадке за скорость — на счёт комиссии кривой.
  if (наценка > 0 && FEE_ACCOUNT) {
    tx.add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: feeWallet, lamports: Math.round(наценка * LAMPORTS) }));
  }
  tx.feePayer = payer;
  tx.recentBlockhash = await блок;
  return {
    transaction: вBase64(tx),
    curve: curve.toBase58(),
    наценка: наценка > 0 && FEE_ACCOUNT ? наценка : 0,
    // Что на самом деле уходит и приходит: количество после подрезки под
    // остаток и запас кривой, и выплата за него. По этим числам
    // приложение пишет историю, а не по оценке из окна.
    tokens: продажа ? единиц / ЕДИНИЦА : null,
    bought: продажа ? null : ожидаем,
    solOut: выплата,
  };
}

/* Закрытие кривой.
 *
 * Вызвать может кто угодно: важно не кто нажал, а что порог достигнут —
 * деньги всё равно уходят получателю, записанному в кривую при
 * создании. Плательщик комиссии нужен только чтобы транзакция вообще
 * попала в сеть.
 *
 * Вместе с монетами кривая выпускает на счёт получателя непроданный
 * остаток и отложенный запас: из них и собирается пара на бирже.
 */
export async function собратьЗакрытие({ payer, mint }) {
  await библиотеки();
  const programId = программа();
  if (!programId) throw new Error("программа кривой не развёрнута");
  if (!адресОк(payer) || !адресОк(mint)) throw new Error("плохой адрес");

  const connection = new Connection(RPC, "confirmed");
  const плательщик = new PublicKey(payer);
  const mintKey = new PublicKey(mint);
  const curve = кривуюДля(mintKey, programId);
  /* Получатель — тот, что записан в самой кривой при запуске, а не
     нынешняя настройка: у токенов, запущенных до смены кошелька
     ликвидности, он прежний, и программа другой не примет. */
  const счётКривой = await connection.getAccountInfo(curve);
  const поля = счётКривой ? поляКривой(счётКривой.data) : null;
  const получатель = поля && поля.destination ? new PublicKey(поля.destination) : new PublicKey(адресЛиквидности() || FEE_ACCOUNT);
  const ata = getAssociatedTokenAddressSync(mintKey, получатель);

  const tx = new Transaction();
  // Счёт под ликвидность заводим здесь же: у получателя его может не
  // быть, а кривая создавать счета не умеет — она только выпускает.
  tx.add(createAssociatedTokenAccountIdempotentInstruction(плательщик, ata, получатель, mintKey));
  tx.add(new TransactionInstruction({
    programId,
    keys: [
      { pubkey: curve, isSigner: false, isWritable: true },
      { pubkey: mintKey, isSigner: false, isWritable: true },
      { pubkey: получатель, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ata, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([3]),
  }));

  tx.feePayer = плательщик;
  tx.recentBlockhash = await свежийБлок(connection);
  return { transaction: вBase64(tx), curve: curve.toBase58(), liquidity: ata.toBase58() };
}

/* Состояние кривой: по нему считаются цена, собранная сумма и полоса до
   листинга. Раскладка та же, что в программе. */
export async function состояние(mint) {
  if (!запускВключён() || !адресОк(mint)) return null;
  await библиотеки();
  const programId = программа();
  const connection = new Connection(RPC, "confirmed");
  const curve = кривуюДля(new PublicKey(mint), programId);
  // Вместе со слотом: по нему живая память отличает прочитанное от более
  // свежего, что уже принёс поток (api/_live.js).
  const { context, value: info } = await connection.getAccountInfoAndContext(curve);
  if (!info || info.data.length < 160) return null;

  const поля = поляКривой(info.data);
  if (!поля) return null;
  ставкиКривых.set(mint, поля.feeBps || 0);
  const {
    версия, закрыта, virtualSol, virtualTokens,
    tokensForSale, graduationSol, feeBps, realSol, tokensSold,
  } = поля;

  const цена = (virtualSol + realSol) / (virtualTokens - tokensSold);
  return {
    версия,
    закрыта,
    curve: curve.toBase58(),
    solСобрано: realSol / LAMPORTS,
    solЦель: graduationSol / LAMPORTS,
    продано: tokensSold / ЕДИНИЦА,
    вПродаже: tokensForSale / ЕДИНИЦА,
    // Цена одной штуки в SOL: резервы считаются в мельчайших единицах,
    // поэтому переводим обе стороны разом.
    ценаSol: (цена * ЕДИНИЦА) / LAMPORTS,
    feeBps,
    // Виртуальные резервы отдаём наружу: по ним цена считается при любом
    // объёме выкупа, и картинка с графиком может нарисовать саму кривую,
    // пока по токену не прошло ни одной сделки.
    virtualSol,
    virtualTokens,
    tokensSold,
    realSol,
    graduationSol,
    // Куда кривая отдаст ликвидность — по нему видно, может ли сервер
    // сам завести пул (api/solana-migrate.js).
    destination: поля.destination ? new PublicKey(поля.destination).toBase58() : null,
    слот: (context && context.slot) || null,
  };
}

/* Метаданные для кошельков и обозревателей. Ссылка на этот адрес
   записывается в токен при запуске, поэтому отвечать нужно всегда — даже
   когда токена в базе ещё нет: кошельки перечитают позже. */
async function метаданные(mint) {
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) return null;
  const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { data } = await db
    .from("tokens")
    .select("name, ticker, logo_url")
    .eq("address", mint)
    .maybeSingle();
  if (!data) return null;
  return {
    name: data.name,
    symbol: data.ticker,
    description: `${data.name} — токен, запущенный в Mintly.`,
    image: data.logo_url || "",
  };
}

/* Потолок сборок с одного адреса. Окно — минута, память — процесса:
   перезапуск обнуляет, и это нормально, цель скромная. */
const СБОРОК_В_МИНУТУ = Number(process.env.SOLANA_BUILD_RATE || 30);
const сборки = new Map();
function пропустить(ключ) {
  const сейчас = Date.now();
  const было = сборки.get(ключ);
  if (!было || сейчас - было.начало > 60_000) {
    сборки.set(ключ, { начало: сейчас, счёт: 1 });
    // Карта не должна расти бесконечно: раз в минуту чистим остывшие.
    if (сборки.size > 5000) {
      for (const [к, з] of сборки) if (сейчас - з.начало > 60_000) сборки.delete(к);
    }
    return true;
  }
  было.счёт += 1;
  return было.счёт <= СБОРОК_В_МИНУТУ;
}

// Общая память на состояние кривой — ровно на секунду (см. ниже).
const состояниеКеш = new Map();
const СОСТОЯНИЕ_МС = 1000;

export default async function handler(req, res) {
  const действие = String((req.query && req.query.action) || "");
  try {
    if (действие === "meta") {
      const m = await метаданные(String(req.query.mint || ""));
      if (!m) return res.status(404).json({ error: "not_found" });
      res.setHeader("Cache-Control", "public, max-age=60");
      return res.status(200).json(m);
    }

    /* Прогрев: приложение зовёт его, когда человек открыл запуск или
       карточку токена, — к нажатию «купить» блок уже лежит в памяти. */
    if (действие === "warm") {
      await библиотеки();
      прогретьБлок();
      return res.status(204).end();
    }

    if (действие === "state") {
      const mint = String(req.query.mint || "");
      /* Карточка спрашивает состояние каждые пару секунд, и зрителей у
         токена может быть много. Секунда общей памяти убирает лишние
         походы в сеть и при этом не заметна: свою сделку человек видит
         в следующем же круге. */
      const было = состояниеКеш.get(mint);
      const s = было && Date.now() - было.ts < СОСТОЯНИЕ_МС
        ? было.тело
        : await состояние(mint);
      if (!s) return res.status(404).json({ error: "not_found" });
      состояниеКеш.set(mint, { ts: Date.now(), тело: s });
      if (состояниеКеш.size > 300) {
        for (const [к, з] of состояниеКеш) if (Date.now() - з.ts > СОСТОЯНИЕ_МС) состояниеКеш.delete(к);
      }
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json(s);
    }

    if (действие === "enabled") {
      return res.status(200).json({
        enabled: запускВключён(),
        program: PROGRAM || null,
        fee: адресОк(FEE_ACCOUNT),
        cluster: /devnet/.test(RPC) ? "devnet" : /testnet/.test(RPC) ? "testnet" : "mainnet-beta",
        /* Параметры кривой отдаём наружу: по ним форма запуска считает,
           сколько токенов достанется за стартовую покупку. Держать их
           второй копией в приложении нельзя — там стояли числа кривой
           TON, и обещанное в форме расходилось с тем, что показывал
           итог запуска. */
        curve: {
          virtualSol: КРИВАЯ.virtualSol,
          virtualTokens: КРИВАЯ.virtualTokens,
          tokensForSale: КРИВАЯ.tokensForSale,
          graduationSol: КРИВАЯ.graduationSol,
          liquidityTokens: КРИВАЯ.liquidityTokens,
          feeBps: КРИВАЯ.feeBps,
          decimals: DECIMALS,
        },
      });
    }

    if (req.method !== "POST") return res.status(405).json({ error: "method_not_allowed" });
    /* Сборка транзакции никого не авторизует — она и не тратит ничего,
       подписывает потом сам человек. Но каждая сборка — это несколько
       запросов к узлу сети, и без потолка один скрипт занял бы собой
       весь лимит узла. Считаем по адресу обратившегося, в памяти
       процесса: точный учёт здесь не нужен, нужна отсечка. */
    const откуда = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "?";
    if (!пропустить(откуда)) return res.status(429).json({ error: "too_often" });
    const тело = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});

    // Отдельный выпуск SPL без кривой, только для публичной Devnet.
    if (действие === "devnet-mint") {
      if (RPC !== "https://api.devnet.solana.com") return res.status(403).json({error:"devnet_only"});
      const {wallet,name,symbol}=тело;
      if (!адресОк(wallet) || typeof name!=="string" || !/^[A-Za-z0-9][A-Za-z0-9 .-]{0,31}$/.test(name) ||
          typeof symbol!=="string" || !/^[A-Z0-9]{1,10}$/.test(symbol)) return res.status(400).json({error:"invalid_input"});
      await библиотеки();
      const connection = new Connection(RPC,"confirmed");
      if (await connection.getGenesisHash() !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") return res.status(503).json({error:"wrong_cluster"});
      const [rent,block]=await Promise.all([getMinimumBalanceForRentExemptMint(connection),connection.getLatestBlockhash()]);
      res.setHeader("Cache-Control","no-store");
      return res.status(200).json(await buildDevMint({wallet,name,symbol,rent,block}));
    }
    if (действие === "launch") {
      const имя = String(тело.name || "").trim();
      const тикер = String(тело.ticker || "").trim().toUpperCase();
      // Латиница: имя и тикер уходят в метаданные контракта, их читает
      // кошелёк при подписи и биржа при листинге — не всякий алфавит
      // там переживает круглый путь. Форма уже режет ввод сама, здесь —
      // подстраховка на случай прямого запроса мимо неё.
      if (!имя || !тикер || !/^[A-Za-z0-9 .,'&-]{1,40}$/.test(имя) || !/^[A-Za-z0-9]{1,12}$/.test(тикер)) {
        return res.status(400).json({ error: "bad_request" });
      }
      const хост = req.headers["x-forwarded-host"] || req.headers.host || "";
      const итог = await собратьЗапуск({
        wallet: тело.wallet,
        name: имя,
        symbol: тикер,
        base: хост ? `https://${хост}` : "",
        buySol: тело.buySol,
      });
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json(итог);
    }

    if (действие === "trade") {
      const итог = await собратьСделку({
        wallet: тело.wallet,
        mint: тело.mint,
        продажа: !!тело.sell,
        amount: тело.amount,
        minOut: тело.minOut,
      });
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json(итог);
    }

    return res.status(400).json({ error: "unknown_action" });
  } catch (err) {
    console.warn("[solana-launch]", err && err.message);
    return res.status(502).json({ error: "failed", detail: String((err && err.message) || err).slice(0, 200) });
  }
}

export async function buildDevMint({wallet,name,symbol,rent,block}) {
  await библиотеки();
  const {createMintToCheckedInstruction}=await import("@solana/spl-token");
  const owner=new PublicKey(wallet);
  const pair=Keypair.generate(), mint=pair.publicKey;
  const ata=getAssociatedTokenAddressSync(mint,owner);
  const tx=new Transaction({feePayer:owner,...block});
  tx.add(
    SystemProgram.createAccount({fromPubkey:owner,newAccountPubkey:mint,lamports:rent,space:MINT_SIZE,programId:TOKEN_PROGRAM_ID}),
    createInitializeMint2Instruction(mint,6,owner,null),
    инструкцияМетаданных({mint,payer:owner,name,symbol,uri:""}),
    createAssociatedTokenAccountIdempotentInstruction(owner,ata,owner,mint),
    createMintToCheckedInstruction(mint,ata,owner,1000000000000n,6),
    createSetAuthorityInstruction(mint,owner,AuthorityType.MintTokens,null)
  );
  tx.partialSign(pair);
  return {mint:mint.toBase58(),transaction:tx.serialize({requireAllSignatures:false}).toString("base64"),cluster:"devnet"};
}
