'use strict';

const BENCHMARK_REQUIREMENTS = [
  {
    id: 'pure_ai',
    key: 'pureAiArena',
    titleEn: 'Pure AI Arena (0 Human Players)',
    titleKk: 'Таза ИИ аренасы (0 адам ойыншы)',
    titleRu: 'Чистая ИИ-арена (0 реальных игроков)',
    descEn: 'Checks whether all seats are reserved for bots.',
    descKk: 'Орындардың барлығы боттарға бөлінгенін тексереді.',
    descRu: 'Проверяет, что все места за столом отведены ботам.',
  },
  {
    id: 'no_handicap',
    key: 'noSafeAppBias',
    titleEn: 'No Protection / Handicap Bias (safeApp OFF)',
    titleKk: 'Қорғау форасы жоқ (safeApp ӨШІРУЛІ)',
    titleRu: 'Без форы и защиты (safeApp ВЫКЛ)',
    descEn: 'Ensures no seat receives artificial vote or night-kill immunity.',
    descKk: 'Ешбір ойыншыға жасанды дауыс немесе түнгі қорғаныс берілмейді.',
    descRu: 'Ни один игрок не получает искусственного иммунитета при голосовании или ночью.',
  },
  {
    id: 'random_roles',
    key: 'noForcedRoles',
    titleEn: 'Unbiased Random Role Assignment (appRole = 0)',
    titleKk: 'Әділ кездейсоқ рөл бөлу (appRole = 0)',
    titleRu: 'Честная случайная раздача ролей (appRole = 0)',
    descEn: 'Seats and roles are Fisher-Yates shuffled with zero manual overrides.',
    descKk: 'Орындар мен рөлдер қолмен араласусыз кездейсоқ араластырылады.',
    descRu: 'Места и роли перемешиваются случайно (Fisher-Yates) без ручной подкрутки.',
  },
  {
    id: 'verbatim_trace',
    key: 'traceComplete',
    titleEn: 'Full Verbatim Prompt & Response Trace (JSONL)',
    titleKk: 'Толық промпт пен жауап журналы (JSONL)',
    titleRu: 'Полный лог промптов и ответов (JSONL)',
    descEn: 'Every LLM call logs exact system/user prompts, decoding params, raw output, private thought, tokens, latency & fallbacks.',
    descKk: 'Әр LLM сұранысы промпттарды, параметрлерді, бастапқы жауапты, жасырын ойды, токендер мен кідірісті сақтайды.',
    descRu: 'Каждый вызов LLM сохраняет точные промпты, параметры генерации, сырой ответ, мысль, токены, задержку и фоллбэки.',
  },
  {
    id: 'zero_leak',
    key: 'noPromptLeakDetected',
    titleEn: 'Automated Anti-Leak Information Isolation',
    titleKk: 'Ақпарат ағып кетпеуін автоматты тексеру',
    titleRu: 'Автоматический аудит отсутствия утечек (Zero-Leak)',
    descEn: 'Checks for known markers of private Mafia information in other prompts.',
    descKk: 'Басқа ойыншылардың сұрауларынан мафияның құпия ақпаратының белгілі белгілерін іздейді.',
    descRu: 'Ищет в запросах мирных известные признаки закрытой информации мафии.',
  },
  {
    id: 'model_manifest',
    key: 'exactManifest',
    titleEn: 'Pinned Model IDs, Reasoning & Cache Accounting',
    titleKk: 'Нақты модель ID, reasoning және кэш есебі',
    titleRu: 'Точные ID моделей, reasoning и учёт кэша',
    descEn: 'Records exact API slugs, providers, reasoning effort, prompt cache hit rates, fallback rates, and USD cost per model.',
    descKk: 'Нақты API идентификаторларын, провайдерді, reasoning режимін, кэш үлесін және USD шығынын тіркейді.',
    descRu: 'Фиксирует точные API-слаги, провайдеров, режим reasoning, долю кэша, долю фоллбэков и стоимость в USD.',
  },
];

const privateMarkers = /Private Mafia notes|Mafia chat tonight:|YOUR MAFIA TEAMMATES|YOUR MAFIA TEAM:|МАФИЯ КОМАНДАҢ:|ТВОЯ КОМАНДА МАФИИ:|MAFIA SECRET \(|МАФИЯ ҚҰПИЯСЫ \(|СЕКРЕТ МАФИИ \(|Vampire bites:|Вампир тістеулері:|Прокусы Вампира:|DON CHECKS:|TWO-FACE AWAKENED|\[(?:Укус Вампира|Вампирдің шағуы|Vampire bite)\]/i;

module.exports = { BENCHMARK_REQUIREMENTS, privateMarkers };
