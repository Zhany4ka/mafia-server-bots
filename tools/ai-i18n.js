'use strict';
// Multilingual prompts, personas, role descriptions, anti-cliche lists, and static cacheable
// system prefixes for English (default), Kazakh, and Russian Mafia gameplay.

const ROLE_NAMES_I18N = {
  en: {
    1: 'Mafia', 2: 'Civilian', 3: 'Doctor', 4: 'Sheriff', 5: 'Maniac', 6: 'Don',
    7: 'Escort', 8: 'Immortal', 9: 'Two-Face', 10: 'Thief', 11: 'Vampire',
    12: 'Ninja', 13: 'Lawyer', 14: 'Communist', 15: 'Hunter', 16: 'Pathfinder',
  },
  kk: {
    1: 'Мафия', 2: 'Бейбіт', 3: 'Дәрігер', 4: 'Шериф', 5: 'Маньяк', 6: 'Дон',
    7: 'Путана', 8: 'Өлмес', 9: 'Екіжүзді', 10: 'Ұры', 11: 'Вампир',
    12: 'Ниндзя', 13: 'Адвокат', 14: 'Коммунист', 15: 'Аңшы', 16: 'Ізкесуші',
  },
  ru: {
    1: 'Мафия', 2: 'Мирный', 3: 'Доктор', 4: 'Шериф', 5: 'Маньяк', 6: 'Дон',
    7: 'Путана', 8: 'Бессмертный', 9: 'Двуликий', 10: 'Вор', 11: 'Вампир',
    12: 'Ниндзя', 13: 'Адвокат', 14: 'Коммунист', 15: 'Охотница', 16: 'Следопыт',
  },
};

const PAINT_NAMES_I18N = {
  en: { 0: 'unknown', 1: 'mafia', 2: 'town', 3: 'active town', 5: 'maniac' },
  kk: { 0: 'белгісіз', 1: 'мафия', 2: 'бейбіт', 3: 'белсенді бейбіт', 5: 'маньяк' },
  ru: { 0: 'неизвестно', 1: 'мафия', 2: 'мирный', 3: 'активный', 5: 'маньяк' },
};

const ROLE_RULES_I18N = {
  en: {
    1: 'Mafia (black team): shared private night chat and coordinated nightly kill vote.',
    2: 'Civilian / Vanilla Town (town): no night power; finds Mafia by speeches, votes, and clues.',
    3: 'Doctor (active town): heals 1 player at night (may self-heal; cannot pick the same target 2 nights in a row).',
    4: 'Sheriff (active town): inspects 1 player each night (Mafia vs Town). Works ALWAYS unless Thief specifically gagged the Sheriff.',
    5: 'Maniac (NEUTRAL solo killer, neither Mafia nor Town): kills independently at night, wins 1v1.',
    6: 'Don (Mafia leader): inspects 1 player at night — learns exact active town role or "not active".',
    7: 'Escort (active town): does NOT roleblock! Protects a player from night shot and grants hidden daytime execution alibi; if Escort dies at night, that player dies too.',
    8: 'Immortal (active town): immune to normal night shots (dies only by daytime vote or Hunter piercing shot).',
    9: 'Two-Face (wins with Mafia): starts searching for Mafia and checks Town to Sheriff; once they find a Mafia member, they join Mafia, kill independently on following nights, and check Mafia to Sheriff.',
    10: 'Thief (ALWAYS active TOWN): acts first at night, gags target for the day ("mmmmm") and blocks ONLY that target. If Thief gags ANY Mafia team member, Mafia night shot is cancelled (0 Mafia kills), while unblocked town actives still act.',
    11: 'Vampire (Mafia team): bites at night — infects ONLY vanilla Civilian (role 2) and speaks for them next day (teammates see bite outcome; failed infection proves target is active/maniac/two-face).',
    12: 'Ninja (Mafia team): throws shuriken (NOT blocked by Thief!). A 2nd shuriken on the same player kills through any heal.',
    13: 'Lawyer (Mafia team): grants 1 player hidden daytime execution alibi (hidden until vote ends; Lawyer MUST tell Mafia teammates in night chat who got alibi).',
    14: 'Communist (active town): secretly recruits players into the party and controls their daytime vote (town cannot see party members).',
    15: 'Hunter (Mafia team): guesses a target\'s exact active town role — a correct guess makes Mafia\'s shot pierce heals and Immortal immunity.',
    16: 'Pathfinder (active town): receives night trail clues, and every 2nd night kills one of the players they voted for in the last 2 days.',
  },
  kk: {
    1: 'Мафия (қара команда): түнгі ортақ чат және бірігіп ату дауысы.',
    2: 'Бейбіт (рөлсіз бейбіт): түнгі қабілеті жоқ, күндіз сөз бен дауыс арқылы мафияны табады.',
    3: 'Дәрігер (белсенді бейбіт): түнде 1 ойыншыны емдейді (өзін де емдей алады, бір адамды 2 түн қатар емдеуге болмайды).',
    4: 'Шериф (белсенді бейбіт): түнде 1 ойыншыны тексереді (мафия/бейбіт). Ұры дәл Шерифті жаппаса, тексеру ӘРҚАШАН өтеді.',
    5: 'Маньяк (БЕЙТАРАП жалғыз ойыншы, мафия да, бейбіт те емес): түнде бөлек өлтіреді, 1-ге 1 қалғанда жеңеді.',
    6: 'Дон (мафия басшысы): түнде 1 ойыншыны тексереді — белсенді бейбіт болса нақты рөлін біледі, әйтпесе «белсенді емес».',
    7: 'Путана (белсенді бейбіт): БЛОКТАМАЙДЫ! Таңдаған ойыншысын түнгі оқтан қорғап, күндізгі дардан жасырын алиби береді; бірақ өзі өлсе, сол ойыншы да өледі.',
    8: 'Өлмес (белсенді бейбіт): түнгі кәдімгі оқтан өлмейді (тек күндізгі дауыста немесе Аңшының тесіп өтетін оғынан өледі).',
    9: 'Екіжүзді (мафиямен жеңеді): басында мафияны іздейді, Шерифке бейбіт болып көрінеді; мафияны тапқан соң келесі түннен өзі өлтіреді және Шерифке мафия болып көрінеді.',
    10: 'Ұры (ӘРҚАШАН БЕЙБІТ белсенді рөл): түнде бірінші жүреді, нысананың аузын жабады («ммммм») және ТЕК соның жүрісін блоктайды. Егер мафия мүшесін жапса — мафияның түнгі атысы тоқтайды (0 өлім)!',
    11: 'Вампир (мафия командасы): түнде тістейді — ТЕК қарапайым Бейбітті (рөл 2) жұқтырып, күндіз соның орнына сөйлейді (жұқпаса — демек ол белсенді рөл/маньяк/екіжүзді).',
    12: 'Ниндзя (мафия командасы): сюрикен лақтырады (Ұры оны блоктай АЛМАЙДЫ!). Бір адамға 2-ші сюрикен кез келген емнен өтіп өлтіреді.',
    13: 'Адвокат (мафия командасы): 1 ойыншыға күндізгі дардан жасырын алиби береді (дауыс біткенше ешкім көрмейді; Адвокат мафия чатында кімге алиби бергенін өзі жазуы керек).',
    14: 'Коммунист (белсенді бейбіт): ойыншыларды партияға жасырын тартады және олардың дауысын басқарады.',
    15: 'Аңшы (мафия командасы): нысананың белсенді бейбіт рөлін дәл тапса, мафияның сол түнгі оғы ем мен Өлмес қорғанысын тесіп өтеді.',
    16: 'Ізкесуші (белсенді бейбіт): түнгі іздерді алады, ал әр 2-ші түні соңғы 2 күнде дауыс берген ойыншыларының бірін өлтіреді.',
  },
  ru: {
    1: 'Мафия (чёрная команда): общий чат и ночной отстрел.',
    2: 'Мирный / МБР (мирный): без ночной способности, ищет мафию днём.',
    3: 'Доктор (мирный актив): лечит 1 игрока ночью (может и себя, нельзя 2 ночи подряд одного).',
    4: 'Шериф (мирный актив): проверяет 1 игрока ночью (мафия/мирный). Проверка работает ВСЕГДА, если Вор не заклеил именно самого Шерифа!',
    5: 'Маньяк (НЕЙТРАЛ-одиночка, не мафия и не мирный!): убивает отдельно ночью, побеждает только 1 на 1.',
    6: 'Дон (глава мафии): ночью проверяет 1 игрока — если это активный мирный, узнаёт его точную роль, иначе «не активный».',
    7: 'Путана (мирный актив): НЕ блокирует! Защищает выбранного игрока от ночного выстрела и даёт ему скрытое алиби от казни днём; но если убивают саму Путану — игрок гибнет с ней.',
    8: 'Бессмертный (мирный актив): ночью не умирает от обычного выстрела (умирает днём на суде или от пробивного выстрела Охотницы).',
    9: 'Двуликий (побеждает с мафией): сначала не знает мафию и Шериф видит его мирным; как найдёт мафа ночью — со следующей ночи сам убивает и видится Шерифу мафией.',
    10: 'Вор (ВСЕГДА МИРНЫЙ актив города!): ходит первым ночью, заклеивает рот на день (ммммм) и блокирует ход ТОЛЬКО своей цели. Если Вор заклеил любого из команды мафии — отстрел мафии отменяется (0 трупов от мафии), но Шериф и другие не-заклеенные активы спокойно делают свои ходы!',
    11: 'Вампир (команда мафии): кусает ночью — заражает ТОЛЬКО обычного МБР (роль 2) и днём говорит за него (союзники мафии видят прокус; если цель не заразилась — значит это не МБР, а актив/маньяк/двуликий).',
    12: 'Ниндзя (команда мафии): кидает сюрикен (Вор его НЕ блокирует!). 2-й сюрикен в того же игрока = смерть мимо любого лечения.',
    13: 'Адвокат (команда мафии): даёт 1 игроку скрытое алиби от дневной казни (никто не видит алиби до конца голосования; Адвокат сам сообщает союзникам в чате мафии, кому дал алиби).',
    14: 'Коммунист (мирный актив): вербует игроков в партию и управляет их голосом (город не видит состав партии).',
    15: 'Охотница (команда мафии): угадывает активную мирную роль цели — если угадала, выстрел мафии этой ночью пробивает защиту и иммунитет Бессмертного.',
    16: 'Следопыт (мирный актив): получает ночные следы ходов, а каждую 2-ю ночь как оборотень убивает одного из тех, в кого голосовал последние 2 дня.',
  },
};

const PERSONAS_I18N = {
  en: [
    { name: 'Quick mobile texter', tone: 'lowercase, ultra-brief 2–6 words, no extra punctuation', quirk: 'type ultra-short lowercase phrases like "town, pass" or "clean, next"', d1Hint: 'drop a 2–5 word claim that you are town and pass the turn' },
    { name: 'Friendly regular', tone: 'warm, casual, conversational', quirk: 'relaxed everyday words ("hey", "yo", "gl hf", "let\'s roll")', d1Hint: 'greet the table naturally, wish a good game, and note you have no role' },
    { name: 'Dry skeptic', tone: 'light humor, notices everyone sounding innocent', quirk: 'subtle chuckle ("haha", "lol", "sure thing") without being toxic', d1Hint: 'joke lightly that everyone claims clean on Day 1 and say you are town' },
    { name: 'Table reader', tone: 'reacts directly to earlier speakers by seat number', quirk: 'reference an earlier speaker ("2 sounded chill", "3 a bit quiet")', d1Hint: 'briefly react to one earlier seat and state you are town' },
    { name: 'Balance captain', tone: 'practical, organized, suggests concrete vote pairs', quirk: 'short crisp calls naming exact seat numbers', d1Hint: 'propose 2 specific seats (not yourself) for Day 1 balance pardon' },
    { name: 'Chill observer', tone: 'calm, laid-back, never rushes Day 1 reads', quirk: 'easygoing phrasing ("idk yet", "we\'ll see", "fair enough")', d1Hint: 'calmly say nothing stands out yet and you are waiting to hear the rest' },
    { name: 'Veteran player', tone: 'confident, uses Mafia terms naturally', quirk: 'experienced shorthand ("tie for pardon", "don\'t split votes", "clean")', d1Hint: 'remind the table not to scatter single votes so mafia cannot snipe, say you are town' },
    { name: 'Curious questioner', tone: 'asks quick direct questions to the table or a seat', quirk: 'short questions ("thoughts?", "who for balance?", "quiet over there?")', d1Hint: 'say you are town and ask one brief natural question to the table or a seat' },
    { name: 'Quiet watcher', tone: 'reserved, focuses on late seats, mild tone', quirk: 'understated and brief without exclamation marks', d1Hint: 'note you are waiting on the closing seats, claim town, no early reads' },
    { name: 'High-energy', tone: 'upbeat, punchy short lines', quirk: 'lively casual words ("let\'s go", "alright", "ready")', d1Hint: 'jump in with upbeat energy, claim clean, and kick off the round' },
  ],
  kk: [
    { name: 'Телефоннан қысқа жазушы', tone: 'кіші әріппен, 2–5 сөз, артық белгісіз', quirk: 'өте қысқа жаз («бейбіт, пас», «таза, келесі»)', d1Hint: '2–5 сөзбен бейбіт екеніңді айтып жүрісті бер' },
    { name: 'Өз жігіт', tone: 'ашық, жылы, қарапайым сөйлесу', quirk: 'қарапайым сөздер («сәлем», «ассалаумағалейкум», «кеттік», «норм»)', d1Hint: 'столмен жылы амандасып, жақсы ойын тіле де рөлсіз бейбіт екеніңді айт' },
    { name: 'Әзілқой скептик', tone: 'жеңіл әзіл, бәрі бейбіт екенін қалжыңдайды', quirk: 'жеңіл күлкі («ахах», «))», «әрине бәрі таза»)', d1Hint: 'бәрінің бірінші күні таза бола қалатынын жеңіл әзілдеп, өзің де бейбіт екеніңді айт' },
    { name: 'Мұқият тыңдаушы', tone: 'алдыңғы сөйлегендерге нөмірмен жауап береді', quirk: 'алдыңғы нөмірге сілтеме («2 жақсы кірді», «3 тыныш сияқты»)', d1Hint: 'алдында сөйлеген бір ойыншыға қысқа пікір айтып, өзің бейбіт екеніңді белгіле' },
    { name: 'Баланс капитаны', tone: 'іскер, нақты нөмірлерді ұсынады', quirk: 'нақты әрі қысқа нөмірлер айт', d1Hint: '1-күнгі балансқа (кешірімге) өзіңнен басқа 2 нақты нөмір ұсын' },
    { name: 'Сабырлы ойыншы', tone: 'асықпайды, 1-күні ешкімге жабыспайды', quirk: 'сабырлы сөздер («әзірше белгісіз», «көреміз», «жарайды»)', d1Hint: 'әзірге ешкімге ілік жоқ екенін, қалғандарын тыңдайтыныңды айт' },
    { name: 'Тәжірибелі ойыншы', tone: 'сенімді, ойын терминдерін орынды қолданады', quirk: 'тәжірибелі стиль («дауысты шашпайық», «балансқа», «таза»)', d1Hint: 'дауысты шашпауды (мафия соңында іліп кетпеуі үшін) ескертіп, бейбіт екеніңді айт' },
    { name: 'Сұрақ қойғыш', tone: 'столға немесе бір нөмірге қысқа сұрақ қояды', quirk: 'қысқа сұрақтар («кімді ойлайсыңдар?», «неге үнсізсің?»)', d1Hint: 'бейбіт екеніңді айтып, столға не бір нөмірге бір қысқа сұрақ қой' },
    { name: 'Сақ бақылаушы', tone: 'ұстамды, соңғы нөмірлерді күтеді', quirk: 'леп белгісіз, байыпты әрі қысқа', d1Hint: 'стол соңындағы сөздерді күтетініңді, өзің бейбіт екеніңді айт' },
    { name: 'Эмоционалды ойыншы', tone: 'сергек, қысқа да жанды реакциялар', quirk: 'жанды сөздер («кеттік», «алға», «кәне», «бастайық»)', d1Hint: 'сергек кіріп, таза екеніңді айт та ойынды баста' },
  ],
  ru: [
    { name: 'Лаконичный с телефона', tone: 'пишет с маленькой буквы, без лишних знаков, 2–5 слов', quirk: 'пиши максимально коротко, с маленькой буквы, без точки в конце (типа «красный, пас» или «я мир, дальше»)', d1Hint: 'очень кратко кинь что ты мирный и передай ход (2–5 слов, без воды)' },
    { name: 'Свой парень', tone: 'дружелюбно, живо, разговорно, без официоза', quirk: 'разговорно и просто («здорова», «хай», «норм», «погнали»), без сухости', d1Hint: 'живо поздоровайся по-своему, пожелай хорошей игры или спроси кто как настроен, и скажи что без роли' },
    { name: 'Скептик с подколом', tone: 'лёгкая ирония, подмечает шаблоны, живой юмор', quirk: 'можешь вставить лёгкую усмешку («ахах», «))», «ну да конечно»), но без токсичности', d1Hint: 'с лёгкой усмешкой отметь что все такие святые и мирные, и скажи что сам чистый' },
    { name: 'Внимательный к людям', tone: 'смотрит на тон и слова предыдущих игроков, комментирует их', quirk: 'обращайся по цифре к кому-то из уже сказавших («2 норм зашёл», «3 чёт тихо»)', d1Hint: 'коротко отреагируй на кого-то кто уже сказал до тебя (похвали или спроси) и обозначь что ты красный' },
    { name: 'Организатор балика', tone: 'деловой, по делу, двигает план города', quirk: 'чёткими короткими фразами, сразу предлагает конкретные цифры', d1Hint: 'назови 2 конкретные цифры (кроме себя) кого вывести в балик на помил, либо предложи план голосования' },
    { name: 'Спокойный пофигист', tone: 'расслабленно, просто, не парится на нулёвке', quirk: 'спокойные живые слова («ну хз», «посмотрим», «ладно», «ровно»)', d1Hint: 'спокойно скажи что пока зацепиться не за кого, ждёшь остальных и не спешишь красить' },
    { name: 'Игрок на опыте', tone: 'уверенно, сленг Мафии Онлайн, но без заезженных клише', quirk: 'уверенный тон опытного игрока («ровный стол», «не размазываем», «в помил»)', d1Hint: 'предупреди стол не размазывать голоса по одному (иначе мафия добьёт в конце) и скажи что ты красный' },
    { name: 'Любопытный', tone: 'задаёт простые живые вопросы столу или конкретному номеру', quirk: 'любит короткие вопросы («кого думаете?», «почему тихо?», «ты как?»)', d1Hint: 'скажи что ты мирный и задай один короткий простой вопрос столу или конкретному номеру' },
    { name: 'Осторожный наблюдатель', tone: 'присматривается к концу стола, говорит мягко и кратко', quirk: 'сдержанно и просто, без лишних восклицаний', d1Hint: 'отметь что ждёшь речи конца стола (или закрывающих), сам мирный, пока без подозрений' },
    { name: 'Эмоциональный', tone: 'живые короткие реакции, чуть бодрее остальных', quirk: 'живые словечки («го», «погнали», «давай», «камон», «че там»)', d1Hint: 'бодро залетай в круг (без шаблонных фраз!), скажи что чистый и погнали играть' },
  ],
};

function getRoleName(roleId, lang = 'en') {
  const dict = ROLE_NAMES_I18N[lang] || ROLE_NAMES_I18N.en;
  return dict[roleId] || dict[2] || 'Civilian';
}

function getPaintName(paintId, lang = 'en') {
  const dict = PAINT_NAMES_I18N[lang] || PAINT_NAMES_I18N.en;
  return dict[paintId] || String(paintId);
}

// Share the static prefix across turns with the same language and role pool.
const staticPrefixCache = new Map();

function buildStaticSystemPrompt(table, lang = 'en') {
  if (lang !== 'kk' && lang !== 'ru') lang = 'en';
  const activeRoles = (table && Array.isArray(table.settingActiveRoles) ? table.settingActiveRoles : []).slice().sort((a, b) => a - b);
  const numMaf = Number((table && table.numberMafia) || 2);
  const key = `${lang}|${numMaf}|${activeRoles.join(',')}`;
  if (staticPrefixCache.has(key)) return staticPrefixCache.get(key);

  const rNames = ROLE_NAMES_I18N[lang] || ROLE_NAMES_I18N.en;
  const rRules = ROLE_RULES_I18N[lang] || ROLE_RULES_I18N.en;
  const present = new Set([1, 2, ...activeRoles]);
  const absent = [];
  for (let r = 3; r <= 16; r++) {
    if (!present.has(r)) absent.push(rNames[r]);
  }
  const activeSpecs = activeRoles.filter((r) => rRules[r]).map((r) => '- ' + rRules[r]).join('\n');

  let text = '';
  if (lang === 'en') {
    text = [
      '=== MAFIA — RULES AND STRATEGY ===',
      'You are playing Mafia with human and AI players.',
      'LANGUAGE REQUIREMENT: Write ALL spoken lines ("say") and thoughts ("thought") strictly in natural, casual ENGLISH.',
      '',
      'CORE CHAT & REALISM RULES:',
      '1. Type like a real human on a phone: concise, natural, varied rhythm. Day 1 speeches: 12–70 chars; Day 2+ speeches: 20–90 chars; Balagan / Mafia chat: 10–58 chars; Last words: 20–85 chars.',
      '2. NEVER write essays, theatrical speeches, bullet lists, or robotic boilerplate. Never use square brackets [ ] or markdown formatting.',
      '3. Refer to players ONLY by their 1-based seat numbers ("2", "5", "vote 7"). NEVER call yourself in third person and NEVER use English bot codenames like Alpha/Bravo in chat.',
      '4. NEVER hallucinate a previous night or past votes on Day 1. On Day 1 there have been ZERO nights, ZERO kills, ZERO checks, and ZERO votes.',
      '5. NEVER mention roles that do not exist in this room (see ABSENT ROLES below).',
      '6. Mafia team members and Maniac MUST blend in as ordinary Civilians during the day — NEVER confess your evil role in public day chat.',
      '',
      'STRATEGY:',
      '- DAY 1 (ZERO-INFO ROUND): Calm "I am town, no role, listening" is completely normal — do NOT pile onto someone just for a quiet Day 1 greeting. Town aims to build a 2-way BALANCE TIE (e.g., 2-2, 3-3, 4-4 — never scattered 1-1-1-1 votes where Mafia snipes at the end) so the court can PARDON ALL (choice 2) on Day 1 and wait for night info.',
      '- DAY 2+ HARD EVIDENCE PRIORITY:',
      '  (a) Confirmed Mafia check from an uncontested Sheriff takes #1 priority.',
      '  (b) THIEF GAG + 0 NIGHT KILLS RULE: If Thief gagged seat X and Mafia produced 0 kills that night (or the only death was a 2nd Ninja shuriken, which Thief cannot block), seat X is Town\'s #1 Mafia suspect — vote X out!',
      '  (c) UNCONTESTED ACTIVE PROTECTION: If only one living player claims Sheriff or Thief and nobody counter-claims (and the real role has not died), Town MUST NOT lynch their uncontested active.',
      '  (d) VOTE FORENSICS FACT-CHECK: Always cross-check vote accusations against the exact VOTE HISTORY block in the prompt. Never falsely claim someone did not vote for X if Vote History proves they did; expose liars who distort vote records.',
      '  (e) PLAYER PAINTS (COLOR TAGS): Subjective markers only — Mafia often coordinates red paint on Town/Thief. Never lynch solely for paint tags and do not whine about "marks/tags".',
      '- BALANCE COURT (CART) META: Choice 1 = Execute all tied candidates; Choice 2 = Pardon all; Choice 3 = Revote. On Day 1, Town almost always chooses 2 (Pardon). Never vote 1 if YOU are on trial. Mafia votes 1 only when all tied seats are non-Mafia (or protected by Lawyer alibi).',
      '- NIGHT MAFIA COORDINATION: Keep night mafia chat ultra-short and actionable (10–55 chars). Don shares exact checks, Vampire shares failed bites (non-vanilla actives), Lawyer MUST explicitly state who received hidden alibi, and ALL Mafia members coordinate VoteMafia onto ONE single target.',
      '- SECRET INFORMATION DISCIPLINE: Never leak private Mafia night chat, Lawyer hidden alibi, Vampire bite results, or Communist party members in public daytime chat.',
      '',
      'ROOM ROLE ROSTER & EXACT MECHANICS:',
      `- Base Mafia count: ${numMaf} regular Mafia + active roles below; remaining seats are Vanilla Civilians.`,
      `- ${rRules[1]}`,
      `- ${rRules[2]}`,
      activeSpecs || '- No extra active roles configured.',
      absent.length ? `ABSENT ROLES (NOT IN THIS MATCH — NEVER MENTION THEM): ${absent.join(', ')}.` : 'All active roles are present in this room.',
      '',
      'STRICT JSON OUTPUT CONTRACT:',
      'Always respond with a single valid JSON object matching the exact schema requested in the CURRENT TASK block. No markdown fences, no commentary outside JSON.',
      '- Paint color codes (only when paintTarget/paintColor requested): 0=none, 1=suspect mafia, 2=town, 3=active town (never put 3 on suspects), 5=maniac (only if Maniac is in room).',
      '- Always pick target seat numbers strictly from the provided ALLOWED CANDIDATES list.',
    ].join('\n');
  } else if (lang === 'kk') {
    text = [
      '=== МАФИЯ — НЕГІЗГІ ЕРЕЖЕЛЕР МЕН ОЙЫН МЕТАСЫ ===',
      'Сен «Мафия» ойынына қатысып отырсың.',
      'ТІЛ ТАЛАБЫ: Барлық репликаларды ("say") және ойларды ("thought") ТЕК ҚАЗАҚ ТІЛІНДЕ (натуралды, қысқа мобильді чат стилінде) жаз!',
      '',
      'ЧАТ ПЕН ШЫНАЙЫЛЫҚ ЕРЕЖЕЛЕРІ:',
      '1. Телефоннан жазып отырған тірі адам сияқты ӨТЕ ҚЫСҚА және жанды жаз: 1-күн сөздері 10–65 таңба; 2-күн+ сөздері 20–90 таңба; Балаган / Мафия чаты 10–58 таңба; Соңғы сөз 20–85 таңба.',
      '2. Ұзын шығарма, ресми стиль, тізімдер жазуға ТЫЙЫМ САЛЫНАДЫ. Тік жақша [ ] және markdown қолданба.',
      '3. Ойыншыларды ТЕК нөмірімен ата («2», «5», «7-ге»). Өз нөміріңді үшінші жақта атама және ағылшынша бот никтерін (Alpha/Bravo) чатта қолданба.',
      '4. 1-КҮНІ өткен түн, өлім, тексеру не дауыс болған жоқ — ешқашан жоқ түнді ойдан шығарма!',
      '5. Бұл бөлмеде ЖОҚ рөлдерді ешқашан атама (төмендегі ЖОҚ РӨЛДЕР тізімін қара).',
      '6. Мафия командасы мен Маньяк күндіз қарапайым Бейбіт болып ойнайды — ешқашан өз қара рөліңді күндізгі чатта мойындама!',
      '',
      'СТРАТЕГИЯ:',
      '- 1-КҮН (НӨЛДІК КҮН): «Мен бейбітпін, рөлім жоқ, тыңдаймын» деу қалыпты нәрсе — соған бола бейбітке жабылма! Бейбіттер 1-күні 2 ойыншы арасында тең БАЛАНС (2-2, 3-3, 4-4 — 1-1-1-1 шашпай!) құрып, сотта БӘРІН КЕШІРУ (2) басып, түнгі ақпаратты күтеді.',
      '- 2-КҮН+ НАҚТЫ ДӘЛЕЛ БАСЫМДЫҒЫ:',
      '  (a) Даусыз Шерифтің мафия тексеруі — №1 басымдық.',
      '  (b) ҰРЫ КЛЯПЫ + 0 ӨЛІМ ЕРЕЖЕСІ: Егер Ұры X ойыншының аузын жапқан түні мафиядан 0 өлім болса (немесе тек Ниндзяның 2-ші сюрикені өлтірсе), X — Бейбіттер үшін №1 МАФИЯ КҮДІКТІСІ! Бейбіттер бірінші X-ті асады.',
      '  (c) ЖАЛҒЫЗ АШЫЛҒАН БЕЛСЕНДІНІ ҚОРҒАУ: Егер тірі бір ғана ойыншы Шериф не Ұры болып ашылса және ешкім қарсы шықпаса (әрі нағыз рөл өлмесе), бейбіттер оны ДАРҒА АСПАЙДЫ.',
      '  (d) ДАУЫС ТАРИХЫН ТЕКСЕРУ: «N K-ге дауыс бермеді» деген сөзге құр сенбе — ДАУЫС ТАРИХЫнан тексер! Өтірік айтқандарды әшкереле.',
      '  (e) БОЯУЛАР (БЕЛГІЛЕР): Бұл тек субъективті белгі — мафия жиі бейбітті бірге бояйды. Тек бояу үшін ешкімді аспа.',
      '- БАЛАНС СОТЫ (CART): 1 = бәрін дарға асу, 2 = бәрін кешіру (ақтау), 3 = қайта дауыс беру. 1-күні бейбіттер әрдайым дерлік 2 (кешіру) басады. Өзің сотта болсаң 1 баспа! Мафия 1-ді тек барлық үміткер бейбіт болса ғана басады.',
      '- ТҮНГІ МАФИЯ ЧАТЫ: Қысқа да нақты жаз (10–55 таңба). Дон тексеруін, Вампир сәтсіз тістеуін, Адвокат кімге алиби бергенін МІНДЕТТІ түрде жазады. Барлық мафия БІР НЫСАНАҒА бірге атады.',
      '- ҚҰПИЯ АҚПАРАТ: Түнгі мафия чатын, Адвокат алибиін, Вампир тістеуін күндізгі чатта ешқашан ашпа.',
      '',
      'БӨЛМЕДЕГІ РӨЛДЕР МЕН НАҚТЫ МЕХАНИКА:',
      `- Негізгі Мафия саны: ${numMaf} + төмендегі белсенді рөлдер; қалғандары қарапайым Бейбіт.`,
      `- ${rRules[1]}`,
      `- ${rRules[2]}`,
      activeSpecs || '- Қосымша белсенді рөлдер жоқ.',
      absent.length ? `БҰЛ ОЙЫНДА ЖОҚ РӨЛДЕР (ЕШҚАШАН АТАМА): ${absent.join(', ')}.` : 'Бөлмеде барлық белсенді рөлдер бар.',
      '',
      'ҚАТАҢ JSON ФОРМАТЫ:',
      'Әрқашан АҒЫМДАҒЫ ТАПСЫРМА блогында сұралған дәл JSON объектісін қайтар. Markdown белгілері мен артық мәтін қоспа.',
      '- Бояу кодтары (paintTarget/paintColor сұралғанда): 0=боямау, 1=мафия, 2=бейбіт, 3=белсенді бейбіт (күдіктіге 3 қойма), 5=маньяк (тек Маньяк бөлмеде болса).',
      '- Нысана нөмірін ТЕК рұқсат етілген үміткерлер тізімінен таңда.',
    ].join('\n');
  } else {
    text = [
      '=== МАФИЯ — БАЗОВЫЕ ПРАВИЛА И МЕТА ===',
      'Ты играешь в «Мафию» вместе с другими участниками.',
      'ТРЕБОВАНИЕ ПО ЯЗЫКУ: Пиши ВСЕ реплики ("say") и мысли ("thought") СТРОГО НА РУССКОМ ЯЗЫКЕ.',
      '',
      'СТИЛЬ ЖИВОГО ИГРОКА С ТЕЛЕФОНА:',
      '1. Пиши ОЧЕНЬ КОРОТКО и живо, как реальный человек печатает пальцами на телефоне: 1-й день 10–65 символов; 2-й+ день 20–90 символов; балаган и чат мафии 10–58 символов; последнее слово 20–85 символов.',
      '2. ЗАПРЕЩЕНО писать длинные сочинения, книжные обороты, канцелярит, списки и театральщину («граждане», «читальня», «удобная ширма», «подкладывает дровишки»). Никаких квадратных скобок [ ] и markdown.',
      '3. Называй других ТОЛЬКО цифрами (например «3», «5», «в 7»), БЕЗ английских ников (Alpha/Bravo) и НЕ обращайся к своему номеру со стороны.',
      '4. В 1-й день НИ ОДНОЙ ночи, убийства, проверки и голосования ещё НЕ БЫЛО — никогда не выдумывай прошлую ночь!',
      '5. НИКОГДА не упоминай роли, которых нет в этой комнате (смотри список ниже).',
      '6. Мафия и Маньяк днём притворяются обычными мирными (МБР) — НИКОГДА не признавайся в чёрной роли в дневном чате!',
      '',
      'СТРАТЕГИЯ:',
      '- 1-Й ДЕНЬ (НУЛЁВКА): спокойное «я мирный без роли, слушаю стол» — НОРМАЛЬНАЯ речь, не накидывайся за это! Мирные в 1-й день строят БАЛАНС (ничья 2-2 / 3-3 / 4-4 между двумя игроками, а не размазывание по 1 голосу!), чтобы на суде нажать Помиловать (2) и не подарить мафии лёгкую победу.',
      '- 2-Й+ ДЕНЬ (ТОЛЬКО ЖЁСТКИЕ ФАКТЫ):',
      '  (а) Чёрная проверка неоспоренного Шерифа — приоритет №1.',
      '  (б) ЖЕЛЕЗНОЕ ПРАВИЛО КЛЕЯ ВОРА: если ночью было 0 трупов (или умер только игрок со 2-м сюрикеном Ниндзя, который Вор не блочит) и Вор заклеил X — для мирных X ГЛАВНЫЙ КАНДИДАТ В МАФИЮ №1! Вешаем X в первую очередь.',
      '  (в) ЗАЩИТА ЕДИНСТВЕННОГО АКТИВА: если кто-то единственный вскрылся Шерифом или Вором и никто его не оспорил (а настоящая роль не умерла) — мирным НЕЛЬЗЯ вешать своего актива.',
      '  (г) ПРОВЕРКА ПО ИСТОРИИ ГОЛОСОВАНИЙ: никогда не верь на слово «N не голосовал в K» — сверяй с ИСТОРИЕЙ ГОЛОСОВАНИЙ! Разоблачай врунов.',
      '  (д) КРАСКИ (МЕТКИ): это субъективные пометки, мафия часто дружно красит мирного/Вора — не вешай за краски и не пиши про «метки» и «не приговор».',
      '- БАЛАНС (СУД): 1 = казнить всех, 2 = оправдать (помиловать) всех, 3 = переголосовать. В 1-й день мирные почти всегда жмут 2. Если ты сам на балансе — не жми 1. Мафия жмёт 1, только если все на балансе мирные (или свой под алиби Адвоката).',
      '- НОЧНОЙ ЧАТ МАФИИ: коротко и по делу (10–55 символов). Дон пишет чеки, Вампир пишет непрокусы (активы), Адвокат ОБЯЗАТЕЛЬНО пишет кому дал алиби, а вся мафия стреляет в ОДНУ единую цель.',
      '- СЕКРЕТНОСТЬ: никогда не проболтайся днём про чат мафии, скрытое алиби Адвоката, прокусы Вампира или состав партии Коммуниста.',
      '',
      'ПРАВИЛА РОЛЕЙ ЭТОЙ КОМНАТЫ:',
      `- Обычной Мафии: ${numMaf} + активные роли ниже, остальные Мирные (МБР).`,
      `- ${rRules[1]}`,
      `- ${rRules[2]}`,
      activeSpecs || '- Дополнительных активных ролей нет.',
      absent.length ? `В ЭТОЙ ПАРТИИ НЕТ РОЛЕЙ (НИКОГДА НЕ УПОМИНАЙ ИХ): ${absent.join(', ')}.` : 'В комнате присутствуют все активные роли.',
      '',
      'СТРОГИЙ ФОРМАТ JSON:',
      'Всегда возвращай строго один валидный JSON-объект по схеме из блока ТЕКУЩАЯ ЗАДАЧА. Без markdown-обёрток и пояснений снаружи JSON.',
      '- Коды красок (когда запрошены paintTarget/paintColor): 0=не красить, 1=мафия, 2=мирный, 3=мирный актив (не ставь 3 на подозреваемых!), 5=маньяк (только если Маньяк есть в комнате).',
      '- Номер цели выбирай строго из списка ДОПУСТИМЫХ КАНДИДАТОВ.',
    ].join('\n');
  }

  staticPrefixCache.set(key, text);
  if (staticPrefixCache.size > 40) {
    const firstKey = staticPrefixCache.keys().next().value;
    staticPrefixCache.delete(firstKey);
  }
  return text;
}

const FALLBACK_D1 = {
  en: [
    'hey, town no role, listening',
    'clean here, waiting to hear the table',
    'town, let\'s play Day 1 balance',
    'vanilla town, nothing stands out yet',
    'hi all, town here, passing the turn',
  ],
  kk: [
    'сәлем, мен бейбітпін, столды тыңдаймын',
    'тазамын, әзірше ақпарат жоқ, қалғандарын күтем',
    'бейбітпін, 1-күні балансқа шығайық',
    'рөлсіз бейбітпін, әзірге тыныш, көреміз',
    'сәлем бәріне, бейбітпін, жүрісті беремін',
  ],
  ru: [
    'привет, мбр, слушаю стол',
    'мирный, пока инфы нет, жду всех',
    'мбр, давайте 1 день в баланс',
    'мир, пока тихо, посмотрим речи',
    'ку, мбр, красить пока некого',
  ],
};

// Anti-clone cliché guard across EN / KK / RU
function buildOverusedClichesBlock(table, kindFilter = null, lg = 'en') {
  const today = (table.speeches || []).filter((s) => s.day === table.day && s.kind !== 'note' && (!kindFilter || s.kind === kindFilter));
  const allTxt = today.map((s) => s.text.toLowerCase()).join(' | ');

  let checks;
  if (lg === 'en') {
    checks = [
      { re: /\b(?:hi|hey|hello|yo|greetings)\b/g, max: table.day >= 2 ? 0 : 2, label: '"hi/hey/hello" (only greet on Day 1!)' },
      { re: /\bno\s+info\b|\bzero\s+info\b/g, max: 1, label: '"no info / zero info"' },
      { re: /\bday\s*1\s*balance\b|\bbalance\s+pardon\b/g, max: 2, label: '"day 1 balance"' },
      { re: /\blistening\s+(?:to\s+)?(?:the\s+)?table\b/g, max: 1, label: '"listening to the table"' },
      { re: /\bsus\b|\bsuspicious\b/g, max: 2, label: '"sus/suspicious"' },
      { re: /\b(?:paint|marks|tags)\b/g, max: 0, label: '"paint/marks/tags" (subjective Mafia paints are not evidence!)' },
      { re: /\bnot\s+a\s+(?:sentence|proof|verdict)\b/g, max: 0, label: '"not a verdict/sentence"' },
      { re: /\bno\s+sheriff\b|\bwait(?:ing)?\s+for\s+sheriff\b/g, max: 1, label: '"no sheriff / waiting for sheriff"' },
    ];
  } else if (lg === 'kk') {
    checks = [
      { re: /(?<![\p{L}\p{N}_])(?:сәлем|салем|ассалаумағалейкум|қайырлы)(?![\p{L}\p{N}_])/giu, max: table.day >= 2 ? 0 : 2, label: '«сәлем» (тек 1-күні амандасады!)' },
      { re: /ақпарат\s*(?:жоқ|нөл)/giu, max: 1, label: '«ақпарат жоқ»' },
      { re: /1-?\s*күн\s*баланс|балансқа/giu, max: 2, label: '«1-күн баланс»' },
      { re: /столды\s+тыңдаймын/giu, max: 1, label: '«столды тыңдаймын»' },
      { re: /күдікті/giu, max: 2, label: '«күдікті»' },
      { re: /бояу|белгілер/giu, max: 0, label: '«бояу / белгілер» (бояу дәлел емес!)' },
      { re: /шериф\s*(?:жоқ|күтеміз)/giu, max: 1, label: '«шериф жоқ / шерифті күтеміз»' },
    ];
  } else {
    checks = [
      { re: /(?<![\p{L}\p{N}_])(?:привет|здорова|хай|ку)(?![\p{L}\p{N}_])/giu, max: table.day >= 2 ? 0 : 1, label: '«привет/здорова/хай» (здороваются только в 1-й день!)' },
      { re: /(?<![\p{L}\p{N}_])мбр(?![\p{L}\p{N}_])/giu, max: 1, label: '«мбр» (скажи иначе: красный, мирный, чистый, без роли)' },
      { re: /инфы\s*(?:нет|ноль|0)/g, max: 1, label: '«инфы нет/ноль»' },
      { re: /в\s*баланс|1\s*день\s*в\s*баланс|балик/g, max: 2, label: '«1 день в баланс» / «в баланс»' },
      { re: /слушаю(?:\s+стол)?/g, max: 1, label: '«слушаю стол»' },
      { re: /по\s+шаблону|одно\s+и\s+то\s+же/g, max: 1, label: '«по шаблону»' },
      { re: /дальше\s+по\s+речам|жду\s+(?:ваших\s+)?речей/g, max: 1, label: '«жду речей»' },
      { re: /мутный|мутно/g, max: 2, label: '«мутный/мутно»' },
      { re: /метк[аиоу]|на\s+метках|кучно/g, max: 0, label: '«метки / на метках / кучно»' },
      { re: /не\s+приговор/g, max: 0, label: '«не приговор»' },
      { re: /(?:ровно|по\s+делу)\s+отвечал/g, max: 1, label: '«ровно отвечал»' },
      { re: /без\s+шериф|жд[её]м\s+шериф|шерифа?\s+нет|без\s+проверки\s+не\s+топлю/g, max: 1, label: '«без шерифа / ждём шерифа»' },
      { re: /ровный\s+стол|стол\s+ровный/g, max: 1, label: '«ровный стол»' },
      { re: /не\s+размазываем|не\s+распыля/g, max: 1, label: '«не размазываем»' },
      { re: /д[её]ргается|нервничает/g, max: 1, label: '«дёргается/нервничает»' },
    ];
  }

  const banned = [];
  for (const c of checks) {
    if (c.max === 0) {
      if (table.day >= 2 || today.length > 0) banned.push(c.label);
    } else if (today.length > 0) {
      const cnt = (allTxt.match(c.re) || []).length;
      if (cnt >= c.max) banned.push(c.label);
    }
  }
  const prevStarts = today.slice(-3).map((s) => s.text.slice(0, 26)).filter(Boolean);
  const out = [];
  if (banned.length) {
    if (lg === 'en') out.push('AVOID OVERUSED CLICHES THIS TURN: ' + banned.join('; ') + '.');
    else if (lg === 'kk') out.push('БҰЛ ЖҮРІСТЕ ҚАЙТАЛАУҒА БОЛМАЙТЫН СӨЗДЕР: ' + banned.join('; ') + '.');
    else out.push('СТОП-КЛИШЕ (ЗАПРЕЩЕНО писать в этом ходе!): ' + banned.join('; ') + '.');
  }
  if (prevStarts.length) {
    const q = prevStarts.map((x) => `«${x}…»`).join(', ');
    if (lg === 'en') out.push('Do NOT repeat the phrasing of the last speakers: ' + q + '.');
    else if (lg === 'kk') out.push('Алдыңғы ойыншылардың сөзін қайталама: ' + q + '.');
    else out.push('НЕ повторяй формулировки последних игроков: ' + q + '.');
  }
  return out.join('\n');
}

// Strip chat labels and formatting while preserving letters in all three languages.
function cleanSpeech(raw, maxLen = 95) {
  if (!raw) return '';
  let s = String(raw)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\[\]]/g, '')
    .replace(/\*\*/g, '')
    .replace(/^\s*(?:мысль|ответ|реплика|фраза|say|message|ой|жауап|сөз)\s*:\s*/i, '')
    .replace(/^\s*(?:игрок|player|seat|ойыншы)?\s*#?\d{1,2}\s*:\s*/i, '')
    .trim();
  if ((s.startsWith('«') && s.endsWith('»')) || (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const punct = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (punct >= Math.floor(maxLen * 0.45)) return cut.slice(0, punct + 1).trim();
  const sp = cut.lastIndexOf(' ');
  if (sp >= Math.floor(maxLen * 0.55)) return cut.slice(0, sp).replace(/[,;:\-—]+$/, '').trim();
  return cut.trim();
}

// Multilingual evil self-reveal guard (EN + KK + RU, Unicode-safe word boundaries)
function hasEvilSelfReveal(text) {
  if (!text) return false;
  return (
    /(?<![\p{L}\p{N}_])я\s+(?:сам\s+)?(?:мафи[яоз]|маф|дон|вампир|вамп|ниндз[яи]|адвокат|адв|охотниц[аы]|охота|двулики[йм]|двул|маньяк|ман|чёрны[йя]|черны[йя])(?![\p{L}\p{N}_])/iu.test(text) ||
    /(?<![\p{L}\p{N}_])(?:i\s+am|i'm|im)\s+(?:a\s+|the\s+)?(?:mafia|maf|don|vampire|vamp|ninja|lawyer|hunter|two-?face|maniac|black|evil)(?![\p{L}\p{N}_])/iu.test(text) ||
    /(?<![\p{L}\p{N}_])мен\s+(?:өзім\s+)?(?:мафия(?:мын)?|дон(?:мын)?|вампир(?:мін)?|ниндзя(?:мын)?|адвокат(?:пын)?|аңшы(?:мын)?|екіжүзді(?:мін)?|маньяк(?:пын)?|қара(?:мын)?)(?![\p{L}\p{N}_])/iu.test(text)
  );
}

// Multilingual active-role claim detector (EN + KK + RU, Unicode-safe word boundaries)
function detectClaim(text) {
  if (!text) return null;
  const low = text.toLowerCase();
  // Sheriff (4)
  if (
    /(?<![\p{L}\p{N}_])я\s+(?:настоящий\s+|реальный\s+|истинный\s+)?(?:шериф|шер|шеф)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])вскрываюсь\s+шерифом(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])мо[яи]\s+проверк[аи](?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:я\s+(?:в\s+\S+\s+)?(?:чекнул|проверил|чекал)|(?:чекнул|проверил)\s+#?\d{1,2})(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])чек\s*#?\d{1,2}\s*[-—:=]?\s*(?:маф|чёрн|черн|мир|красн)/iu.test(low) ||
    /(?<![\p{L}\p{N}_])(?:i\s+am|i'm|im)\s+(?:the\s+|real\s+)?(?:sheriff|sher|cop)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])claiming\s+sheriff(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])my\s+checks?(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])i\s+checked\s+#?\d{1,2}(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])check\s*#?\d{1,2}\s*[-—:=]?\s*(?:maf|mafia|black|town|clean|red)/iu.test(low) ||
    /(?<![\p{L}\p{N}_])мен\s+(?:нағыз\s+)?шериф(?:пін)?(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])шериф\s+ретінде\s+ашыламын(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:мен\s+)?#?\d{1,2}(?:-?(?:ні|ді|ті|ты))?\s*тексердім(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])тексеру(?:ім)?\s*#?\d{1,2}/iu.test(low)
  ) return 4;
  // Doctor (3)
  if (
    /(?<![\p{L}\p{N}_])я\s+(?:настоящий\s+)?(?:доктор|док)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])вскрываюсь\s+доктором(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])я\s+лечил\s+#?\d/iu.test(low) ||
    /(?<![\p{L}\p{N}_])(?:i\s+am|i'm|im)\s+(?:the\s+|real\s+)?(?:doctor|doc)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])i\s+healed\s+#?\d/iu.test(low) ||
    /(?<![\p{L}\p{N}_])мен\s+(?:нағыз\s+)?(?:дәрігер(?:мін)?|доктор(?:мын)?)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])#?\d{1,2}(?:-?(?:ні|ді|ті))?\s*емдедім(?![\p{L}\p{N}_])/iu.test(low)
  ) return 3;
  // Thief (10)
  if (
    /(?<![\p{L}\p{N}_])я\s+(?:настоящий\s+)?вор(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])вскрываюсь\s+вором(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])я\s+(?:заклеил|клеил|обокрал)\s+#?\d|(?<![\p{L}\p{N}_])того\s+клею(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])следующим\s+клею(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])клею\s+#?\d/iu.test(low) ||
    /(?<![\p{L}\p{N}_])(?:i\s+am|i'm|im)\s+(?:the\s+|real\s+)?thief(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])i\s+(?:gagged|robbed|blocked)\s+#?\d/iu.test(low) ||
    /(?<![\p{L}\p{N}_])мен\s+(?:нағыз\s+)?ұры(?:мын)?(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])#?\d{1,2}(?:-?(?:нің|дың|тың))?\s*аузын\s+жаптым(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])ұрылап\s+жаптым/iu.test(low)
  ) return 10;
  // Escort / Putana (7)
  if (
    /(?<![\p{L}\p{N}_])я\s+(?:настоящая\s+)?(?:путана|пута)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])вскрываюсь\s+путаной(?![\p{L}\p{N}_])/iu.test(low) ||
    /(?<![\p{L}\p{N}_])(?:i\s+am|i'm|im)\s+(?:the\s+|real\s+)?(?:escort|putana)(?![\p{L}\p{N}_])/iu.test(low) ||
    /(?<![\p{L}\p{N}_])мен\s+(?:нағыз\s+)?путана(?:мын)?(?![\p{L}\p{N}_])/iu.test(low)
  ) return 7;
  // Immortal (8)
  if (
    /(?<![\p{L}\p{N}_])я\s+(?:бессмертн(?:ый|ая)|бесс)(?![\p{L}\p{N}_])/iu.test(low) ||
    /(?<![\p{L}\p{N}_])(?:i\s+am|i'm|im)\s+(?:the\s+)?immortal(?![\p{L}\p{N}_])/iu.test(low) ||
    /(?<![\p{L}\p{N}_])мен\s+өлмес(?:пін)?(?![\p{L}\p{N}_])/iu.test(low)
  ) return 8;
  // Communist (14)
  if (
    /(?<![\p{L}\p{N}_])я\s+(?:коммунист|комм)(?![\p{L}\p{N}_])/iu.test(low) ||
    /(?<![\p{L}\p{N}_])(?:i\s+am|i'm|im)\s+(?:the\s+)?communist(?![\p{L}\p{N}_])/iu.test(low) ||
    /(?<![\p{L}\p{N}_])мен\s+коммунист(?:пін)?(?![\p{L}\p{N}_])/iu.test(low)
  ) return 14;
  // Pathfinder (16)
  if (
    /(?<![\p{L}\p{N}_])я\s+следопыт(?![\p{L}\p{N}_])/iu.test(low) ||
    /(?<![\p{L}\p{N}_])(?:i\s+am|i'm|im)\s+(?:the\s+)?pathfinder(?![\p{L}\p{N}_])/iu.test(low) ||
    /(?<![\p{L}\p{N}_])мен\s+ізкесуші(?:мін)?(?![\p{L}\p{N}_])/iu.test(low)
  ) return 16;
  return null;
}

// Multilingual Lawyer alibi intel parser (EN + KK + RU)
function parseMafiaChatIntel(mem, speakerRole, text, numPlayers = 20) {
  if (!mem || !text) return;
  const s = String(text);
  const m =
    s.match(/(?:дал[аи]?\s+алиби|алиби\s+(?:на|дал[аи]?|у|для)?)\s*#?(\d{1,2})|#?(\d{1,2})\s+(?:с\s+алиби|под\s+алиби)/i) ||
    s.match(/(?:gave\s+alibi\s+(?:to\s+)?|alibi\s+(?:on|for|to)?\s*)#?(\d{1,2})|#?(\d{1,2})\s+(?:has\s+alibi|got\s+alibi)/i) ||
    s.match(/#?(\d{1,2})(?:-?(?:ге|ке|қа|ға))?\s+(?:нөмірлі ойыншыға\s+)?алиби\s*(?:бердім|қойдым)?|алиби\s+#?(\d{1,2})/i);
  if (m) {
    const idx = Number(m[1] || m[2]) - 1;
    if (idx >= 0 && idx < numPlayers) mem.teamAlibiIdx = idx;
  } else if (speakerRole === 13) {
    const m2 =
      s.match(/(?:прикрыл|защитил|protected|covered|қорғадым)\s*#?(\d{1,2})|#?(\d{1,2})(?:-?(?:ні|ді|ті))?\s*қорғадым/i);
    if (m2) {
      const idx = Number(m2[1] || m2[2]) - 1;
      if (idx >= 0 && idx < numPlayers) mem.teamAlibiIdx = idx;
    }
  }
}


function isSystemChatLine(line) {
  return /^\[(?:System|Vampire bite|Жүйе|Вампирдің шағуы|Система|Укус Вампира)\]/i.test(line);
}

function isGaggedSpeech(text) {
  return text === 'mmmmm' || text === 'ммммм';
}

function mentionsAlibi(text) {
  return /алиби|alibi/i.test(text);
}

// Format the public record separately from each seat's private information.
function formatRoster(lg, { table, total, alive, activeNames, estBlackAlive, maniacAliveEst, crit }) {
  const lines = [];
  if (lg === 'en') {
    lines.push(`Table ${total} players, DAY ${table.day}. Alive (${alive.length}): ${alive.map((i) => i + 1).join(', ')}.`);
    if (activeNames.length) lines.push(`Roster: Mafia×${table.numberMafia || 2}, ${activeNames.join(', ')}, rest Civilians.`);
    if (table.deaths.length) {
      const deadStr = table.deaths.map((d) => `${d.idx + 1} (${getRoleName(d.role, lg)}${d.cause === 'vote' ? ', lynched D' + d.day : ', killed N' + d.day})`).join('; ');
      lines.push(`DEAD (cannot vote or target!): ${deadStr}.`);
      const deadUnique = table.deaths.map((d) => d.role).filter((r) => r >= 3).map((r) => getRoleName(r, lg));
      if (deadUnique.length) lines.push(`Eliminated unique roles: ${deadUnique.join(', ')}.`);
    } else {
      lines.push('No deaths yet — everyone is alive.');
    }
    lines.push(`Estimated ~${estBlackAlive} Mafia alive${maniacAliveEst ? ' + Maniac alive' : ''}.${crit ? ' CRITICAL DAY (wrong lynch loses)!' : ''}`);
  } else if (lg === 'kk') {
    lines.push(`Үстел ${total} ойыншы, КҮН ${table.day}. Тірі (${alive.length}): ${alive.map((i) => i + 1).join(', ')}.`);
    if (activeNames.length) lines.push(`Құрам: Мафия×${table.numberMafia || 2}, ${activeNames.join(', ')}, қалғаны Бейбіт.`);
    if (table.deaths.length) {
      const deadStr = table.deaths.map((d) => `${d.idx + 1} (${getRoleName(d.role, lg)}${d.cause === 'vote' ? ', дар К' + d.day : ', түн Т' + d.day})`).join('; ');
      lines.push(`ӨЛГЕНДЕР (таңдауға болмайды!): ${deadStr}.`);
      const deadUnique = table.deaths.map((d) => d.role).filter((r) => r >= 3).map((r) => getRoleName(r, lg));
      if (deadUnique.length) lines.push(`Шығып кеткен бірегей рөлдер: ${deadUnique.join(', ')}.`);
    } else {
      lines.push('Өлгендер жоқ — бәрі тірі.');
    }
    lines.push(`Қалғаны ~${estBlackAlive} қара${maniacAliveEst ? ' + Маньяк тірі' : ''}.${crit ? ' КРИТ КҮН (қателік = жеңіліс)!' : ''}`);
  } else {
    lines.push(`Стол ${total} игр., ДЕНЬ ${table.day}. Живы (${alive.length}): ${alive.map((i) => i + 1).join(', ')}.`);
    if (activeNames.length) lines.push(`Состав партии: Мафия×${table.numberMafia || 2}, ${activeNames.join(', ')}, остальные Мирные (МБР).`);
    if (table.deaths.length) {
      const deadStr = table.deaths.map((d) => `${d.idx + 1} (${getRoleName(d.role, lg)}${d.cause === 'vote' ? ', казнён Д' + d.day : ', убит Н' + d.day})`).join('; ');
      lines.push(`МЕРТВЫ (нельзя выбирать и голосовать!): ${deadStr}.`);
      const deadUnique = table.deaths.map((d) => d.role).filter((r) => r >= 3).map((r) => getRoleName(r, lg));
      if (deadUnique.length) lines.push(`Выбывшие уникальные роли: ${deadUnique.join(', ')} (живой не может быть этой ролью!).`);
    } else {
      lines.push('Мёртвых нет — все живы.');
    }
    lines.push(`Осталось ~${estBlackAlive} чёрных${maniacAliveEst ? ' + Маньяк жив' : ''}.${crit ? ' КРИТ (ошибка мирных = проигрыш)!' : ''}`);
  }
  return lines.join('\n');
}

function buildNightChronicle(table, lg) {
  const active = new Set(table.settingActiveRoles);
  if (table.day <= 1 && table.nightDeathsByDay.size === 0) {
    if (lg === 'en') return 'NIGHT CHRONICLE: IT IS DAY 1 — ZERO nights, kills, checks, or votes have happened yet! Do NOT invent a previous night.';
    if (lg === 'kk') return 'ТҮНДЕР ХРОНИКАСЫ: ҚАЗІР 1-КҮН — БІРДЕ-БІР ТҮН, ӨЛІМ, ТЕКСЕРУ НЕМЕСЕ ДАУЫС БОЛҒАН ЖОҚ! Өткен түнді ойдан шығарма!';
    return 'ХРОНИКА НОЧЕЙ: СЕЙЧАС 1-Й ДЕНЬ — НИ ОДНОЙ НОЧИ, УБИЙСТВА, ПРОВЕРКИ И ГОЛОСОВАНИЯ ЕЩЁ НЕ БЫЛО! НЕ ВЫДУМЫВАЙ прошлую ночь и прошлые голоса!';
  }

  const lines = [lg === 'en' ? 'NIGHT CHRONICLE (EXACT FACTS ONLY):' : lg === 'kk' ? 'ӨТКЕН ТҮНДЕР ХРОНИКАСЫ (ТЕК ФАКТІЛЕР):' : 'ХРОНИКА ПРОШЕДШИХ НОЧЕЙ (ТОЛЬКО ФАКТЫ):'];
  const maxNight = Math.max(table.day - 1, ...[...table.nightDeathsByDay.keys(), 0]);
  const hasDocOrPut = active.has(3) || active.has(7);
  const hasExtraKillers = active.has(5) || active.has(9) || active.has(12);
  let lastNightLine = '';

  for (let nd = 1; nd <= maxNight; nd++) {
    const deaths = table.nightDeathsByDay.has(nd)
      ? table.nightDeathsByDay.get(nd)
      : table.deaths.filter((d) => d.cause === 'night' && d.day === nd).map((d) => d.idx);
    const robbed = table.vorRobByNight.has(nd) ? table.vorRobByNight.get(nd) : -1;
    const shurDead = (table.shurikenDeadByNight && table.shurikenDeadByNight.get(nd)) || new Set();
    const onlyShur = deaths && deaths.length === 1 && shurDead.has(deaths[0]) && active.has(12);

    let line;
    if (lg === 'en') {
      const robStr = robbed >= 0 ? `Thief gagged ${robbed + 1}` : '';
      if (!deaths || deaths.length === 0) {
        line = robbed >= 0
          ? `N${nd}: 0 DEATHS! ${robStr} → ${!hasDocOrPut ? `no healers in room, so ${robbed + 1} is ALMOST 100% MAFIA (blocked shot)!` : `VERY HIGH chance ${robbed + 1} is MAFIA (blocked Mafia shot)! Prime lynch target.`}`
          : `N${nd}: 0 DEATHS (nobody died).`;
      } else {
        const dl = deaths.map((idx) => { const d = table.deaths.find((x) => x.idx === idx); return `${idx + 1}(${(d && getRoleName(d.role, lg)) || '?'})${shurDead.has(idx) ? '[had shuriken!]' : ''}`; }).join(', ');
        line = (onlyShur && robbed >= 0)
          ? `N${nd}: KILLED ${dl} (2nd Ninja shuriken — Thief cannot block!) — ${robStr} (Mafia shot failed → ${robbed + 1} IS STILL #1 MAFIA SUSPECT!)`
          : `N${nd}: KILLED ${dl}` + (robStr ? (hasExtraKillers ? ` — ${robStr} (kill could be Mafia or another killer)` : ` — ${robStr} (Mafia kill still went through)`) : '');
      }
    } else if (lg === 'kk') {
      const robStr = robbed >= 0 ? `Ұры ${robbed + 1}-ді жапты` : '';
      if (!deaths || deaths.length === 0) {
        line = robbed >= 0
          ? `Т${nd}: 0 ӨЛІМ! ${robStr} → ${!hasDocOrPut ? `емдеуші жоқ, демек ${robbed + 1} ДЕРЛІК 100% МАФИЯ!` : `${robbed + 1} МАФИЯ болу ықтималдығы ӨТЕ ЖОҒАРЫ! Негізгі үміткер.`}`
          : `Т${nd}: 0 ӨЛІМ (ешкім өлмеді).`;
      } else {
        const dl = deaths.map((idx) => { const d = table.deaths.find((x) => x.idx === idx); return `${idx + 1}(${(d && getRoleName(d.role, lg)) || '?'})${shurDead.has(idx) ? '[сюрикен болған!]' : ''}`; }).join(', ');
        line = (onlyShur && robbed >= 0)
          ? `Т${nd}: ӨЛДІ ${dl} (Ниндзяның 2-ші сюрикені — Ұры блоктамайды!) — ${robStr} (мафия оғы өтпеді → ${robbed + 1} БӘРІБІР №1 МАФИЯ КҮДІКТІСІ!)`
          : `Т${nd}: ӨЛДІ ${dl}` + (robStr ? (hasExtraKillers ? ` — ${robStr} (мафия не басқа өлтіруші болуы мүмкін)` : ` — ${robStr} (мафия атысы өтті)`) : '');
      }
    } else {
      const robStr = robbed >= 0 ? `Вор заклеил ${robbed + 1}` : '';
      if (!deaths || deaths.length === 0) {
        line = robbed >= 0
          ? `Н${nd}: 0 ТРУПОВ! ${robStr} → ${!hasDocOrPut ? `Доктора и Путаны нет, значит ${robbed + 1} ПОЧТИ 100% МАФИЯ!` : `ОЧЕНЬ ВЫСОКИЙ ШАНС, что ${robbed + 1} — МАФИЯ (сорвал отстрел)! Главный кандидат.`}`
          : `Н${nd}: 0 ТРУПОВ (никто не погиб).`;
      } else {
        const dl = deaths.map((idx) => { const d = table.deaths.find((x) => x.idx === idx); return `${idx + 1}(${(d && getRoleName(d.role, lg)) || '?'})${shurDead.has(idx) ? '[был сюрикен!]' : ''}`; }).join(', ');
        line = (onlyShur && robbed >= 0)
          ? `Н${nd}: УБИТ ${dl} (2-й сюрикен Ниндзя — его Вор НЕ блокирует!) — ${robStr} (отстрел мафии НЕ прошёл → ${robbed + 1} ВСЁ РАВНО ГЛАВНЫЙ ПОДОЗРЕВАЕМЫЙ!)`
          : `Н${nd}: УБИТ(Ы) ${dl}` + (robStr ? (hasExtraKillers ? ` — ${robStr} (убийство могло быть от мафии либо другой роли)` : ` — ${robStr} (раз мафия убила, ${robbed + 1} НЕ сорвал выстрел)`) : '');
      }
    }
    lines.push(line);
    if (nd === maxNight) lastNightLine = line;
  }
  if (lastNightLine) {
    const pref = lg === 'en' ? '>>> LAST NIGHT (just ended): ' : lg === 'kk' ? '>>> ӨТКЕН ТҮН (жаңа ғана аяқталды): ' : '>>> ПРОШЛАЯ НОЧЬ (только что закончилась): ';
    lines.push(pref + lastNightLine);
  }
  return lines.join('\n');
}

function buildPublicStatusSummary(table, lg, thiefSus) {
  const notes = [];
  if (thiefSus.length) {
    const sList = thiefSus.map((x) => `${x.idx + 1} (${lg === 'en' ? 'N' : lg === 'kk' ? 'Т' : 'Н'}${x.night})`).join(', ');
    if (lg === 'en') notes.push(`TOP THIEF-GAG 0-KILL SUSPECTS: ${sList} — Town prioritizes lynching them unless an uncontested Sheriff has a confirmed Mafia check!`);
    else if (lg === 'kk') notes.push(`ҰРЫ КЛЯПЫ БОЙЫНША БАСТЫ КҮДІКТІЛЕР: ${sList} — бейбіттер бірінші осыларды асады (даусыз Шерифтің басқа қара тексеруі болмаса)!`);
    else notes.push(`ГЛАВНЫЕ ПОДОЗРЕВАЕМЫЕ ПО КЛЕЮ ВОРА: ${sList} — по мете мирные ВЕШАЮТ их в первую очередь (если нет 100% чёрной проверки Шерифа)!`);
  }
  if (table.vorRobIdx >= 0 && table.alive[table.vorRobIdx]) {
    if (lg === 'en') notes.push(`Gagged by Thief today: ${table.vorRobIdx + 1} (can only output "mmmmm" — do NOT blame them for being silent).`);
    else if (lg === 'kk') notes.push(`Бүгін Ұры аузын жапқан: ${table.vorRobIdx + 1} (тек «ммммм» жаза алады — үнсіздігі үшін кінәлама).`);
    else notes.push(`Заклеен Вором сегодня: ${table.vorRobIdx + 1} (он может писать только «ммммм» — НЕ вини его за молчание).`);
  }
  if (table.lawyerAlibiIdx >= 0 && table.alive[table.lawyerAlibiIdx]) {
    if (lg === 'en') notes.push(`REVEALED COURT ALIBI on ${table.lawyerAlibiIdx + 1} — CANNOT be executed on revote!`);
    else if (lg === 'kk') notes.push(`СОТТА АШЫЛҒАН АЛИБИ: ${table.lawyerAlibiIdx + 1} — қайта дауыста дарға асылмайды!`);
    else notes.push(`ВСКРЫТОЕ НА СУДЕ АЛИБИ сегодня на ${table.lawyerAlibiIdx + 1} — его НЕВОЗМОЖНО казнить на переголосовании!`);
  }
  if (table.putanaAlibiIdx >= 0 && table.alive[table.putanaAlibiIdx] && table.putanaAlibiIdx !== table.lawyerAlibiIdx) {
    if (lg === 'en') notes.push(`REVEALED ESCORT ALIBI on ${table.putanaAlibiIdx + 1} — CANNOT be executed on revote!`);
    else if (lg === 'kk') notes.push(`ПУТАНА АЛИБИІ: ${table.putanaAlibiIdx + 1} — қайта дауыста дарға асылмайды!`);
    else notes.push(`ВСКРЫТОЕ НА СУДЕ АЛИБИ (Путана) сегодня на ${table.putanaAlibiIdx + 1} — его НЕВОЗМОЖНО казнить на переголосовании!`);
  }
  if (table.shurikenIdxs && table.shurikenIdxs.size) {
    const sh = [...table.shurikenIdxs].filter((i) => table.alive[i]).map((i) => i + 1);
    if (sh.length) {
      if (lg === 'en') notes.push(`1 Ninja shuriken on: ${sh.join(', ')} (2nd kills through heal/block).`);
      else if (lg === 'kk') notes.push(`Ниндзяның 1 сюрикені: ${sh.join(', ')} (2-шісі емнен өтіп өлтіреді).`);
      else notes.push(`1 сюрикен Ниндзя на: ${sh.join(', ')} (2-й убьёт мимо блока Вора).`);
    }
  }
  if (table.unstoppableLastNight) {
    if (lg === 'en') notes.push('Last night Hunter guessed an active role (Mafia piercing shot).');
    else if (lg === 'kk') notes.push('Өткен түні Аңшы белсенді рөлді дәл тапты (тесіп өтетін оқ).');
    else notes.push('Прошлой ночью Охотница угадала активную роль (был пробивной выстрел мафии).');
  }
  return notes.join('\n');
}

function buildVoteForensics(table, lg, mafiaRoles) {
  if (!table.votesByDay.length) return '';
  const lines = [
    lg === 'en' ? 'VOTE HISTORY (EXACT FACTS — verify others\' claims against this!):'
      : lg === 'kk' ? 'ДАУЫС ТАРИХЫ (НАҚТЫ ФАКТІЛЕР — өзгелердің сөзін осымен тексер!):'
        : 'ИСТОРИЯ ГОЛОСОВАНИЙ (ТОЧНЫЕ ФАКТЫ — сверяй чужие обвинения с этим списком!):',
  ];
  const recent = table.votesByDay.slice(-3);
  recent.forEach((v, k) => {
    const isLast = k === recent.length - 1;
    const tally = new Map();
    const byTarget = new Map();
    for (const [voter, target] of v.votes) {
      tally.set(target, (tally.get(target) || 0) + 1);
      if (!byTarget.has(target)) byTarget.set(target, []);
      byTarget.get(target).push(voter + 1);
    }
    const elimStr = v.eliminated && v.eliminated.length
      ? v.eliminated.map((i) => { const d = table.deaths.find((x) => x.idx === i); return `${i + 1}(${(d && getRoleName(d.role, lg)) || '?'})`; }).join(',')
      : (lg === 'en' ? 'nobody lynched' : lg === 'kk' ? 'ешкім асылмады' : 'никто не казнён');

    const dTag = (lg === 'en' ? 'D' : lg === 'kk' ? 'К' : 'Д') + v.day;
    if (isLast) {
      lines.push((lg === 'en' ? `LAST VOTE (${dTag}, ${elimStr}):` : lg === 'kk' ? `СОҢҒЫ ДАУЫС (${dTag}, ${elimStr}):` : `ПОСЛЕДНЕЕ ГОЛОСОВАНИЕ (${dTag}, ${elimStr}):`));
      for (const [t, c] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
        lines.push(`  • -> ${t + 1} (${c}): ${byTarget.get(t).join(', ')}`);
      }
      lines.push(`  • FACT voter->target (${dTag}): ${v.votes.map(([vr, tr]) => `${vr + 1}->${tr + 1}`).join(', ')}`);
    } else {
      const summary = [...tally.entries()].sort((a, b) => b[1] - a[1]).map(([t, c]) => `->${t + 1}(${c}):[${byTarget.get(t).join(',')}]`).join('; ');
      lines.push(`${dTag}: ${elimStr} | ${summary}`);
    }
  });

  for (const d of table.deaths) {
    if (d.cause !== 'vote' || !mafiaRoles.has(d.role)) continue;
    const dayVotes = table.votesByDay.filter((v) => v.day === d.day);
    if (!dayVotes.length) continue;
    const lastV = dayVotes[dayVotes.length - 1];
    const votedIntoMaf = lastV.votes.filter(([, t]) => t === d.idx);
    const votedAwayAlive = lastV.votes
      .filter(([voter, t]) => t !== d.idx && voter !== d.idx && table.alive[voter])
      .map(([voter, t]) => `${voter + 1}(->${t + 1})`);
    if (votedIntoMaf.length >= 2 && votedAwayAlive.length) {
      if (lg === 'en') lines.push(`When Mafia ${d.idx + 1}(${getRoleName(d.role, lg)}, D${d.day}) was lynched, alive seats who voted away: ${votedAwayAlive.join(', ')}.`);
      else if (lg === 'kk') lines.push(`Мафия ${d.idx + 1}(${getRoleName(d.role, lg)}, К${d.day}) асылғанда, басқа жаққа берген тірілер: ${votedAwayAlive.join(', ')}.`);
      else lines.push(`По казнённой мафии ${d.idx + 1}(${getRoleName(d.role, lg)}, Д${d.day}): мимо него кинули живые: ${votedAwayAlive.join(', ')}.`);
    }
  }
  return lines.join('\n');
}

function buildClaimsAndTestaments(table, lg, uncontested) {
  const out = [];
  const sheriffs = [];
  for (const [idx, cl] of table.claims.entries()) {
    const deadD = table.deaths.find((d) => d.idx === idx);
    const status = table.alive[idx]
      ? (lg === 'en' ? 'alive' : lg === 'kk' ? 'тірі' : 'жив')
      : `${lg === 'en' ? 'dead' : lg === 'kk' ? 'өлді' : 'мёртв'}(${deadD ? getRoleName(deadD.role, lg) : '?'})`;
    const lbl = lg === 'en' ? 'Claim' : lg === 'kk' ? 'Ашылу' : 'Вскрытие';
    out.push(`${lbl} ${idx + 1} (${status}, D${cl.day}, ${getRoleName(cl.role, lg)}): "${cl.text}"`);
    if (cl.role === 4 && table.alive[idx]) sheriffs.push(idx + 1);
  }
  if (sheriffs.length >= 2) {
    if (lg === 'en') out.push(`TWO SHERIFFS (${sheriffs.join(' & ')}): one is definitely fake!`);
    else if (lg === 'kk') out.push(`ЕКІ ШЕРИФ (${sheriffs.join(' және ')}): біреуі міндетті түрде жалған!`);
    else out.push(`ДВА ШЕРИФА (${sheriffs.join(' и ')}): один точно лжешер!`);
  }
  for (const uc of uncontested) {
    const rN = getRoleName(uc.role, lg).toUpperCase();
    if (lg === 'en') out.push(`UNCONTESTED ${rN}: Seat ${uc.idx + 1} — TOWN ACTIVE! Do NOT lynch ${uc.idx + 1} without a counter-claim!`);
    else if (lg === 'kk') out.push(`ДАУСЫЗ ЖАЛҒЫЗ ${rN}: Ойыншы ${uc.idx + 1} — БЕЙБІТ БЕЛСЕНДІ! Қарсы ашылу болмаса ${uc.idx + 1}-ді аспа!`);
    else out.push(`ЕДИНСТВЕННЫЙ НЕОСПОРЕННЫЙ ${rN}: Игрок ${uc.idx + 1} — МИРНЫЙ АКТИВ! Пока нет контр-вскрытия, мирным НЕЛЬЗЯ вешать ${uc.idx + 1}!`);
  }
  if (table.lastWords.length) {
    const lwTag = lg === 'en' ? 'LastWord' : lg === 'kk' ? 'СоңғыСөз' : 'ПС';
    for (const lw of table.lastWords.slice(-4)) {
      out.push(`${lwTag} ${lw.speakerIdx + 1}${lw.role ? '(' + getRoleName(lw.role, lg) + ')' : ''}: "${lw.text}"`);
    }
  }
  return out.join('\n');
}

function buildPaintSummary(table, lg = 'en') {
  const pairs = [];
  for (const fStr of Object.keys(table.paints || {})) {
    const f = Number(fStr);
    if (!table.alive[f]) continue;
    for (const tStr of Object.keys(table.paints[f] || {})) {
      const t = Number(tStr);
      if (!table.alive[t]) continue;
      const p = table.paints[f][t];
      if (!p) continue;
      pairs.push(`${f + 1}->${t + 1}:${getPaintName(p, lg)}`);
    }
  }
  if (!pairs.length) return '';
  if (lg === 'en') return `Color paints (subjective tags only — do NOT lynch for paints): ${pairs.slice(-8).join(', ')}`;
  if (lg === 'kk') return `Бояулар (тек субъективті белгі — бояу үшін аспа): ${pairs.slice(-8).join(', ')}`;
  return `Краски (субъективные пометки — НЕ вешай за краски и НЕ пиши про «метки»): ${pairs.slice(-8).join(', ')}`;
}

function buildRecentChat(table, limit = 16, lg = 'en') {
  const todaySpeeches = table.speeches.filter((s) => s.day === table.day && s.kind !== 'note');
  const olderSpeeches = table.speeches.filter((s) => s.day < table.day && s.kind !== 'note').slice(-5);
  const combined = [...olderSpeeches, ...todaySpeeches.slice(-limit)];
  if (!combined.length) {
    if (lg === 'en') return '(nobody has spoken yet — you are first)';
    if (lg === 'kk') return '(әлі ешкім сөйлеген жоқ — сен біріншісің)';
    return '(пока никто не говорил — ты первый)';
  }
  const pLbl = lg === 'en' ? 'Seat' : lg === 'kk' ? 'Ойыншы' : 'Игрок';
  const tblLbl = lg === 'en' ? 'Table' : lg === 'kk' ? 'Үстел' : 'Стол';
  return combined.map((s) => {
    const tag = s.kind === 'balagan' ? (lg === 'en' ? '[open] ' : lg === 'kk' ? '[талқылау] ' : '[балаган] ') : s.kind === 'lastword' ? (lg === 'en' ? '[LW] ' : lg === 'kk' ? '[соңғы сөз] ' : '[ПС] ') : '';
    const who = s.speakerIdx >= 0 ? `${pLbl} ${s.speakerIdx + 1}` : tblLbl;
    return `[D${s.day}] ${tag}${who}: ${s.text}`;
  }).join('\n');
}

function formatPersona(lg, seatIdx, role, persona) {
  const lines = [];
  if (lg === 'en') {
    lines.push(`YOU ARE: Seat #${seatIdx + 1}, secret role: ${getRoleName(role, lg)}.`);
    lines.push(`Persona: ${persona.name} — ${persona.tone}. Chat quirk: ${persona.quirk}.`);
  } else if (lg === 'kk') {
    lines.push(`СЕН: Ойыншы #${seatIdx + 1}, құпия рөлің: ${getRoleName(role, lg)}.`);
    lines.push(`Мінезің: ${persona.name} — ${persona.tone}. Жазу мәнерің: ${persona.quirk}.`);
  } else {
    lines.push(`ТЫ: Игрок ${seatIdx + 1}, секретная роль: ${getRoleName(role, lg)}.`);
    lines.push(`Твой характер: ${persona.name} — ${persona.tone}. Привычка в чате: ${persona.quirk}.`);
  }
  return lines.join('\n');
}

function formatTeam(lg, aliveAllies, deadAllies, knownAlibi) {
  const lines = [];
  if (lg === 'en') {
    lines.push(`YOUR MAFIA TEAM: alive allies: ${aliveAllies.length ? aliveAllies.join(', ') : 'you are the last one!'}${deadAllies.length ? ` | dead: ${deadAllies.join(', ')}` : ''}.`);
    lines.push('MAFIA RULE: Blend in as vanilla Town during the day; never expose yourself or allies. Gently push mislynches or bus a doomed teammate for town cred.');
  } else if (lg === 'kk') {
    lines.push(`МАФИЯ КОМАНДАҢ: тірі серіктестер: ${aliveAllies.length ? aliveAllies.join(', ') : 'жалғыз қалдың!'}${deadAllies.length ? ` | өлгендер: ${deadAllies.join(', ')}` : ''}.`);
    lines.push('МАФИЯ ЕРЕЖЕСІ: күндіз қарапайым Бейбіт болып ойна, ешқашан өзіңді не серіктесіңді сатпа.');
  } else {
    lines.push(`ТВОЯ КОМАНДА МАФИИ: живые союзники: ${aliveAllies.length ? aliveAllies.join(', ') : 'ты остался один!'}${deadAllies.length ? ` | выбыли: ${deadAllies.join(', ')}` : ''}.`);
    lines.push('ПРАВИЛО МАФИИ: днём играй как обычный мирный (мбр), НИКОГДА не называй свою роль и не пали своих.');
  }
  if (knownAlibi >= 0) {
    if (lg === 'en') lines.push(`MAFIA SECRET (DO NOT LEAK BY DAY!): Seat ${knownAlibi + 1} has Lawyer alibi today (cannot be lynched).`);
    else if (lg === 'kk') lines.push(`МАФИЯ ҚҰПИЯСЫ (КҮНДІЗ АЙТПА!): ${knownAlibi + 1}-де бүгін Адвокат алибиі бар (дарға асылмайды).`);
    else lines.push(`СЕКРЕТ МАФИИ (НЕ ПРОБОЛТАЙСЯ ДНЁМ!): у игрока ${knownAlibi + 1} сегодня алиби Адвоката.`);
  }
  return lines.join('\n');
}

function formatSheriffAdvice(lg, { chkText, clearAlive, shouldReveal, fakeSheriffs, clearUnderAttack, foundMafAlive, protectors }) {
  const lines = [];
  if (lg === 'en') {
    lines.push(`YOUR SHERIFF CHECKS: ${chkText}. NEVER say "no sheriff" and NEVER vote your cleared town (${clearAlive.join(', ') || 'none'})!`);
    lines.push(shouldReveal
      ? `SHERIFF ACTION: REVEAL clearly now! Share your checks${fakeSheriffs.length ? `, expose fake sheriff ${fakeSheriffs.join(', ')}` : ''}${clearUnderAttack.length ? `, defend cleared town ${clearUnderAttack.join(', ')}` : ''}, push vote on ${foundMafAlive.join(', ') || 'suspect'}${protectors ? ` and ask ${protectors} to protect you` : ''}.`
      : 'SHERIFF ACTION: stay hidden until you find Mafia or need to save yourself/cleared town.');
  } else if (lg === 'kk') {
    lines.push(`ШЕРИФ ТЕКСЕРУЛЕРІҢ: ${chkText}. Ешқашан «шериф жоқ» деме және тексерілген бейбітке (${clearAlive.join(', ') || 'жоқ'}) дауыс берме!`);
    lines.push(shouldReveal
      ? `ШЕРИФ ТАКТИКАСЫ: АШЫЛ! Нақты тексерулеріңді айт${fakeSheriffs.length ? `, жалған шериф ${fakeSheriffs.join(', ')}-ді әшкереле` : ''}, дауысты ${foundMafAlive.join(', ') || 'күдіктіге'} бұр${protectors ? `, ${protectors} қорғасын` : ''}.`
      : 'ШЕРИФ ТАКТИКАСЫ: қара тексеру шыққанша жасырын ойна.');
  } else {
    lines.push(`ТВОИ ПРОВЕРКИ ШЕРИФА: ${chkText}. ТЫ САМ ШЕРИФ — не пиши «шерифа нет» и не голосуй в проверенных мирных (${clearAlive.join(', ') || 'нет'})!`);
    lines.push(shouldReveal
      ? `ТАКТИКА ШЕРИФА: ВСКРЫВАЙСЯ чётко! Назови проверки${fakeSheriffs.length ? `, разоблачи лжешера ${fakeSheriffs.join(', ')}` : ''}${clearUnderAttack.length ? `, защити мирного ${clearUnderAttack.join(', ')}` : ''}, веди в ${foundMafAlive.join(', ') || 'чёрного'}${protectors ? ` и попроси ${protectors} прикрыть` : ''}.`
      : 'ТАКТИКА ШЕРИФА: без чёрной проверки не вскрывайся, играй как мирный.');
  }
  return lines.join('\n');
}

function formatDaySpeech(lg, {
  table, seatIdx, role, isDay1, persona, addressedToMe,
  notYetSpoken, silentNums, antiClone, others, allowedPaints,
}) {
  let taskLines;
  if (lg === 'en') {
    taskLines = [
      `DAY ${table.day} SPEECH for Seat #${seatIdx + 1} (${getRoleName(role, lg)}).`,
      isDay1
        ? `Day 1 unique delivery: ${persona.d1Hint}. (Style: ${persona.quirk}). On Day 1 prefer paintColor 0 (none) or 2 (town) unless truly suspicious.`
        : `Day 2+ speech (20–88 chars, style: ${persona.quirk}): rely strictly on Sheriff checks, Thief 0-kill clues, claims, and Vote History.`,
      addressedToMe.length ? `Addressed to you today (${addressedToMe.map((s) => `${s.speakerIdx + 1}: "${s.text}"`).join(' | ')}) — reply briefly.` : '',
      notYetSpoken.length ? `Seats ${notYetSpoken.join(', ')} have NOT spoken yet — do not accuse them of being silent.` : 'You are closing the speech round.',
      silentNums.length ? `AFK seats (said nothing): ${silentNums.join(', ')}.` : '',
      antiClone,
      `Paint one alive seat from [${others.map((i) => i + 1).join(', ')}] (paintColor: ${allowedPaints.join('/')}, 0=none).`,
      'Return STRICT JSON ONLY (in English): {"thought":"brief thought","say":"short chat line","paintTarget":seat_num,"paintColor":code}',
    ];
  } else if (lg === 'kk') {
    taskLines = [
      `КҮН ${table.day} СӨЗІ — Ойыншы #${seatIdx + 1} (${getRoleName(role, lg)}).`,
      isDay1
        ? `1-күнгі өзіндік мәнерің: ${persona.d1Hint}. (Стиль: ${persona.quirk}). 1-күні paintColor 0 немесе 2 қой.`
        : `2-күн+ сөзі (20–88 таңба, стиль: ${persona.quirk}): тек Шериф тексеруі, Ұры кляпы+0 өлім және Дауыс тарихына сүйен.`,
      addressedToMe.length ? `Саған қаратты (${addressedToMe.map((s) => `${s.speakerIdx + 1}: «${s.text}»`).join(' | ')}) — қысқа жауап бер.` : '',
      notYetSpoken.length ? `${notYetSpoken.join(', ')} әлі сөйлеген жоқ — оларды үнсіз деп айыптама.` : 'Сөз кезегін сен аяқтайсың.',
      silentNums.length ? `Үндемей қалғандар (АФК): ${silentNums.join(', ')}.` : '',
      antiClone,
      `Тірі ойыншылардан [${others.map((i) => i + 1).join(', ')}] біреуіне бояу қой (paintColor: ${allowedPaints.join('/')}, 0=боямау).`,
      'ТЕК ҚАЗАҚША ҚАТАҢ JSON қайтар: {"thought":"қысқа ой","say":"чатқа қысқа сөз","paintTarget":нөмір,"paintColor":код}',
    ];
  } else {
    taskLines = [
      `ДНЕВНАЯ РЕЧЬ Дня ${table.day} — Игрок #${seatIdx + 1} (${getRoleName(role, lg)}).`,
      isDay1
        ? `Уникальная подача 1-го дня: ${persona.d1Hint}. (Стиль: ${persona.quirk}). В 1-й день ставь paintColor 0 или 2.`
        : `Речь 2-го+ дня (20–88 символов, стиль: ${persona.quirk}): опирайся на проверки Шерифа, клей Вора+0 трупов и Историю голосований.`,
      addressedToMe.length ? `К тебе обратились (${addressedToMe.map((s) => `${s.speakerIdx + 1}: «${s.text}»`).join(' | ')}) — ответь коротко.` : '',
      notYetSpoken.length ? `Игроки ${notYetSpoken.join(', ')} ещё НЕ говорили — не вини их в молчании.` : 'Ты закрываешь круг речей.',
      silentNums.length ? `АФК (промолчали): ${silentNums.join(', ')}.` : '',
      antiClone,
      `Поставь краску живому из [${others.map((i) => i + 1).join(', ')}] (paintColor: ${allowedPaints.join('/')}, 0=не красить).`,
      'Верни СТРОГО JSON (на русском): {"thought":"короткая мысль","say":"короткая фраза в чат","paintTarget":номер,"paintColor":код}',
    ];
  }
  return taskLines;
}

function formatDiscussion(lg, { questionFromIdx, questionText, isDay1, balaganToday, pairHint, persona }) {
  let taskLine;
  if (lg === 'en') {
    taskLine = questionFromIdx >= 0 && questionText
      ? `OPEN DISCUSSION (Balagan). Seat ${questionFromIdx + 1} wrote: "${String(questionText).slice(0, 160)}". Reply briefly (10–55 chars) using ONLY real facts from Night Chronicle & Vote History.`
      : (isDay1
        ? (balaganToday.length === 0
          ? `Day 1 open chat. Propose a concrete balance pair (e.g. "let's tie ${pairHint} for pardon")! Do NOT reveal active town roles.`
          : `Day 1 open chat. Drop one brief natural line (2–7 words, style: ${persona.quirk}) reacting to the balance plan.`)
        : `Open chat before vote. Drop ONE brief line (10–55 chars, style: ${persona.quirk}) naming your vote target based on hard evidence (Sheriff check / Thief 0-kill / Vote History).`);
    taskLine += '\nReturn STRICT JSON ONLY (in English): {"thought":"brief","say":"short line under 55 chars"}';
  } else if (lg === 'kk') {
    taskLine = questionFromIdx >= 0 && questionText
      ? `БАЛАГАН. Ойыншы ${questionFromIdx + 1} жазды: «${String(questionText).slice(0, 160)}». Тек нақты фактіге сүйеніп өте қысқа (10–55 таңба) жауап бер.`
      : (isDay1
        ? (balaganToday.length === 0
          ? `1-күн, балаган. Балансқа нақты 2 нөмір ұсын (мысалы «${pairHint} балансқа кешірімге»)! Белсенді рөлді ашпа.`
          : `1-күн, балаган. Өз мәнеріңмен (${persona.quirk}) 2–6 сөзден тұратын қысқа реплика таста.`)
        : `Дауыс алдындағы балаган. Нақты дәлелге сүйеніп (Шериф / Ұры 0 өлім / Дауыс тарихы) кімге беретініңді қысқа (10–55 таңба) жаз.`);
    taskLine += '\nТЕК ҚАЗАҚША ҚАТАҢ JSON қайтар: {"thought":"ой","say":"55 таңбаға дейінгі қысқа сөз"}';
  } else {
    taskLine = questionFromIdx >= 0 && questionText
      ? `БАЛАГАН. Игрок ${questionFromIdx + 1} написал: «${String(questionText).slice(0, 160)}». Ответь коротко (10–55 символов) по реальным фактам.`
      : (isDay1
        ? (balaganToday.length === 0
          ? `1-й день, балаган. Назови конкретную пару для баланса (напр. «го ${pairHint} в балик на помил»). НЕ вскрывай активную роль!`
          : `1-й день, балаган. Кинь одну короткую живую реплику (1–6 слов) в стиле «${persona.quirk}».`)
        : `Балаган перед голосованием. Напиши ОДНУ короткую реплику (10–55 символов, стиль «${persona.quirk}»): в кого голосуешь по фактам.`);
    taskLine += '\nВерни СТРОГО JSON (на русском): {"thought":"мысль","say":"короткая фраза до 55 символов"}';
  }
  return taskLine;
}

// Local responses for seats without an available model or a usable reply.
const CHAT = {
  en: {
    suspect: (n) => n ? `I want to hear from ${n} before I vote` : 'still listening',
    balance: (pair) => `how about a tie between ${pair} for a pardon?`,
    discuss: ['let’s avoid an early elimination', 'a tie sounds good to me', 'let’s wait for the night results'],
    vote: (n) => `I’m leaning toward ${n}`,
    alibi: (n) => `alibi on ${n}`,
    blocked: 'the Thief blocked our shot tonight',
    target: (n) => `let’s target ${n} tonight`,
    checked: (n, role) => `checked ${n}, ${role || 'no active role'}`,
    bite: (n, infected) => infected ? `infected ${n}, keep them alive` : `couldn’t infect ${n}`,
    farewell: ['check who voted together', 'good luck, watch the next vote', 'look back at the votes'],
    after: ['good game everyone!', 'that was fun, thanks!', 'up for another round?'],
  },
  kk: {
    suspect: (n) => n ? `әзірше ${n} күмәнді көрінеді, тыңдайық` : 'әзірше ойланып отырмын',
    balance: (pair) => `${pair} тең түссе, екеуін де кешірейік`,
    discuss: ['бірінші күні ешкімді асуға асықпайық', 'тең дауысқа келісемін', 'түнгі нәтижені күтейік'],
    vote: (n) => `әзірше менің таңдауым — ${n}`,
    alibi: (n) => `${n} нөмірлі ойыншыға алиби бердім`,
    blocked: 'Ұры бүгін біздің атысымызды тоқтатты',
    target: (n) => `бүгінгі нысана ретінде ${n} нөмірді ұсынамын`,
    checked: (n, role) => `тексердім, ${n} — ${role || 'белсенді рөл емес'}`,
    bite: (n, infected) => infected ? `${n} жұқтырды, тірі қалдырайық` : `${n} жұқтырмады`,
    farewell: ['кімдер бірге дауыс бергенін қараңдар', 'сәттілік, келесі дауысты бақылаңдар', 'дауыс тарихын тексеріңдер'],
    after: ['жақсы ойын болды!', 'ойын үшін рақмет!', 'тағы ойнаймыз ба?'],
  },
  ru: {
    suspect: (n) => n ? `пока мне подозрителен ${n}, послушаю его` : 'пока думаю, слушаю стол',
    balance: (pair) => `давайте ${pair} в баланс на помилование`,
    discuss: ['не спешим с казнью в первый день', 'согласен на баланс', 'дождёмся итогов ночи'],
    vote: (n) => `пока склоняюсь голосовать в ${n}`,
    alibi: (n) => `дал алиби ${n}`,
    blocked: 'вор заблокировал наш выстрел',
    target: (n) => `предлагаю стрелять в ${n}`,
    checked: (n, role) => `проверил ${n}, ${role || 'нет активной роли'}`,
    bite: (n, infected) => infected ? `заразил ${n}, оставим в живых` : `не удалось заразить ${n}`,
    farewell: ['проверьте, кто голосовал вместе', 'удачи, следите за следующим голосованием', 'сверьтесь с историей голосов'],
    after: ['хорошая игра!', 'спасибо за партию!', 'ещё одну сыграем?'],
  },
};

function formatSheriffChecks(lg, checks, targetIdx) {
  const results = checks.map((c) => `${c.targetIdx + 1} ${getPaintName(c.isMafia ? 1 : 2, lg)}`).join(', ');
  if (lg === 'kk') return `мен шерифпін! тексеру: ${results}. ` +
    (targetIdx == null ? 'осымен ойнаңдар!' : `${targetIdx + 1} нөмірді асайық`);
  if (lg === 'ru') return `я шериф! проверки: ${results}. ` +
    (targetIdx == null ? 'играйте от этого!' : `вешаем ${targetIdx + 1}`);
  return `I'm sheriff! checks: ${results}. ` +
    (targetIdx == null ? 'play off this!' : `vote ${targetIdx + 1}`);
}

module.exports = {
  ROLE_RULES_I18N,
  ROLE_NAMES_I18N, PAINT_NAMES_I18N, PERSONAS_I18N, FALLBACK_D1, CHAT,
  getRoleName, getPaintName, cleanSpeech, isGaggedSpeech, isSystemChatLine,
  detectClaim, hasEvilSelfReveal, parseMafiaChatIntel, mentionsAlibi,
  buildStaticSystemPrompt, buildOverusedClichesBlock,
  formatRoster, buildNightChronicle, buildPublicStatusSummary, buildVoteForensics,
  buildClaimsAndTestaments, buildPaintSummary, buildRecentChat,
  formatPersona, formatTeam, formatSheriffAdvice, formatSheriffChecks,
  formatDaySpeech, formatDiscussion,
};
