const diagram = (id, title, type, prompt, source) => ({
  id, title, type, prompt, lang: 'mermaid', source
});

const json = (id, title, type, prompt, lang, value) => ({
  id, title, type, prompt, lang, source: JSON.stringify(value, null, 2)
});

const chart = (id, title, type, prompt, value) =>
  json(id, title, type, prompt, 'dsh-chart', { source: 'Демонстрационные данные', ...value });

const widget = (id, title, type, prompt, value) =>
  json(id, title, type, prompt, 'dsh-ui', { v: 1, ...value });

const catalogId = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';
const openSurface = (surfaceId, components, dataModel) => ({
  version: '1.0',
  createSurface: { surfaceId, catalogId, components, dataModel }
});

const surface = (id, title, type, prompt, value) =>
  json(id, title, type, prompt, 'a2ui', value);

const visual = (id, title, type, prompt, value) =>
  json(id, title, type, prompt, 'dsh-visual', value);

const sailboat = `<svg viewBox="0 0 360 220" xmlns="http://www.w3.org/2000/svg">
  <rect x="0" y="112" width="360" height="108" rx="10" fill="#EAF2FC"/>
  <path d="M0 120 Q30 112 60 120 T120 120 T180 120 T240 120 T300 120 T360 120" fill="none" stroke="#86ADD7" stroke-width="2"/>
  <path d="M135 116 L220 116 L204 138 L147 138 Z" fill="#7554B5"/>
  <path d="M176 36 V112 L130 112 Z" fill="#A48CD8"/>
  <path d="M182 58 V112 L222 112 Z" fill="#D9CFF3"/>
  <path d="M179 44 V114" stroke="#3F3370" stroke-width="2" fill="none"/>
  <path d="M176 140 V196" stroke="#62738D" stroke-width="2" stroke-dasharray="3 3" fill="none"/>
  <path d="M164 166 H188 M163 172 H189 M158 186 Q162 201 176 191 Q190 201 194 186" fill="none" stroke="#62738D" stroke-width="2.5" stroke-linecap="round"/>
  <ellipse cx="286" cy="114" rx="34" ry="9" fill="#CFE1C4"/>
  <path d="M288 112 Q280 92 286 76" fill="none" stroke="#8A6745" stroke-width="4"/>
  <path d="M286 78 Q266 64 260 86 Q276 76 286 84 Q298 62 312 82 Q296 74 286 86 Q280 60 268 64 Q280 68 286 84" fill="#5C9B69"/>
  <path d="M232 140 L244 118 L254 137 L264 128 L280 152 Z" fill="#8394A9"/>
  <path d="M88 84 H140 M128 76 L140 86 L128 94" fill="none" stroke="#4D8FA8" stroke-width="2" stroke-linecap="round"/>
  <path d="M78 98 H126 M114 90 L126 100 L114 108" fill="none" stroke="#4D8FA8" stroke-width="2" stroke-linecap="round"/>
  <text x="14" y="22" fill="currentColor" font-size="12" font-weight="700">WIND — помогает</text>
  <text x="14" y="39" fill="currentColor" font-size="10">Автотесты</text>
  <text x="346" y="22" text-anchor="end" fill="currentColor" font-size="12" font-weight="700">ISLAND — цель</text>
  <text x="346" y="39" text-anchor="end" fill="currentColor" font-size="10">Delivery за 5 дней</text>
  <text x="14" y="188" fill="#324C6B" font-size="11" font-weight="700">ANCHOR — тормозит</text>
  <text x="14" y="204" fill="#324C6B" font-size="10">Очередь review</text>
  <text x="346" y="180" text-anchor="end" fill="#8E4A46" font-size="11" font-weight="700">ROCKS — риски</text>
  <text x="346" y="196" text-anchor="end" fill="#8E4A46" font-size="10">Внешние API</text>
</svg>`;

export const examples = [
  widget('cinema','Два билета в «Орбиту»','Тестовый кинотеатр',
    'Выбери сеанс и два места. Проверь цену и пройди тестовую бронь. Реальных списаний нет.', {template:'cinema'}),
  surface('dashboard','Продажи и таблица','Собственный каталог',
    'Покажи график и точные значения в одной карточке A2UI.', {
      version:'1.0',createSurface:{surfaceId:'dashboard',catalogId:'local.dsh:chat-ui/v1',components:[
        {id:'root',component:'Column',children:['plot','numbers']},
        ...['Chart','DataTable'].map((component,i)=>({id:i?'numbers':'plot',component,value:{
          type:'bar',title:'Продажи',unit:'шт.',labels:['Янв','Фев','Мар'],series:[{name:'Продано',data:[120,160,135]}],source:'Демо'
        }}))
      ]}
    }),
  json('dataset','Месяцы из набора данных','Локальный набор','Покажи месяцы по идентификатору, без передачи строк модели.','dsh-chart',{dataset:'demo-monthly'}),
  diagram('request-path', 'Маршрут запроса в Harness', 'Блок-схема',
    'Покажи, как запрос проходит от чата до модели и где проверяются разрешения.',
    `flowchart LR
    chat["Чат"] --> host["Harness Host"]
    host --> model["Провайдер модели"]
    model -->|Текст| result["Ответ в чате"]
    model -->|Вызов инструмента| policy{"Есть разрешение?"}
    policy -->|Да| tool["Инструмент"]
    policy -->|Нужно согласие| review["Подтверждение"]
    review -->|Одобрено| tool
    tool --> host`),
  diagram('review-workflow', 'Цикл ревью изменений', 'Блок-схема',
    'Как правки движутся от черновика к релизу и где возвращаются автору?',
    `flowchart LR
    draft["Черновик"] --> tests["Проверки"]
    tests --> review{"Ревью"}
    review -->|Есть замечания| draft
    review -->|Одобрено| merge["Слияние"]
    merge --> release["Релиз"]`),
  diagram('seat-sequence', 'Проверка мест перед бронью', 'Последовательность',
    'Разложи по шагам выбор пары мест и проверку у продавца.',
    `sequenceDiagram
    actor U as Зритель
    participant C as Чат
    participant H as Host
    participant S as Продавец
    U->>C: Выбирает два места
    C->>H: Просит проверить
    H->>S: Запрашивает наличие и полную цену
    alt Места доступны
      S-->>H: Подтверждает наличие
      H-->>C: Показывает условия брони
      C-->>U: Просит подтверждение
    else Одно место занято
      S-->>H: Возвращает обновлённую схему
      H-->>C: Обновляет места
    end`),
  diagram('render-sequence', 'Подготовка ответа со схемой', 'Последовательность',
    'Что происходит с Mermaid-блоком от генерации до показа в чате?',
    `sequenceDiagram
    participant M as Модель
    participant C as Чат
    participant V as Валидатор
    participant R as Рендерер
    M->>C: Поток Markdown
    M-->>C: Блок завершён
    C->>V: Проверить исходник
    alt Допустимая схема
      V->>R: Передать проверенный блок
      R-->>C: Показать диаграмму
    else Ошибка синтаксиса
      V-->>C: Показать исходный текст
    end`),
  diagram('order-states', 'Состояния тестового заказа', 'Автомат состояний',
    'Покажи жизненный цикл заказа с истечением брони и проверкой платежа.',
    `stateDiagram-v2
    state "Выбор мест" as Draft
    state "Временная бронь" as Held
    state "Проверка платежа" as Checking
    state "Билеты получены" as Issued
    state "Бронь истекла" as Expired
    [*] --> Draft
    Draft --> Held: Условия подтверждены
    Held --> Checking: Покупатель оплатил
    Held --> Expired: Время вышло
    Checking --> Issued: Заказ подтверждён
    Checking --> Draft: Платёж отклонён
    Issued --> [*]
    Expired --> [*]`),
  diagram('catalog-relations', 'Модель каталога кинотеатра', 'Связи данных',
    'Какие данные понадобятся для фильма, сеанса, зоны зала и места?',
    `erDiagram
    FILM ||--o{ SHOWTIME : "показывается"
    HALL ||--o{ SHOWTIME : "принимает"
    HALL ||--o{ SEAT : "содержит"
    SHOWTIME ||--o{ OFFER : "предлагает"
    SEAT ||--o{ OFFER : "занимает"
    FILM {
      string id PK
      string title
    }
    SHOWTIME {
      string id PK
      datetime startsAt
    }
    SEAT {
      string id PK
      int row
      int number
    }
    OFFER {
      string id PK
      int priceRub
      string status
    }`),
  diagram('pilot-gantt', 'Пилот визуальных ответов', 'План работ',
    'Наметь две недели на рендерер, проверку и небольшой пилот.',
    `gantt
    title Пилот за две недели
    dateFormat YYYY-MM-DD
    axisFormat %d.%m
    section Реализация
    Схемы и графики : render, 2026-09-07, 4d
    Интерактивные шаблоны : widgets, after render, 3d
    section Проверка
    Узкая колонка и темы : visual, 2026-09-11, 3d
    Регрессия : checks, after widgets, 3d
    section Пилот
    Локальный запуск : milestone, after checks, 0d`),
  diagram('work-pie', 'Из чего состоит спринт', 'Круговая диаграмма',
    'Покажи учебный пример распределения времени команды.',
    `pie showData
      title Часы команды за спринт
      "Разработка" : 42
      "Проверка" : 22
      "Исследование" : 16
      "Дизайн" : 12
      "Документация" : 8`),
  diagram('renderer-classes', 'Компоненты клиентского рендерера', 'Диаграмма классов',
    'Набросай модель типов для регистрации схем, виджетов и графиков.',
    `classDiagram
    class Registry {
      +register(language, renderer)
      +resolve(language)
    }
    class Renderer {
      +validate(source)
      +mount(container, source)
    }
    class DiagramRenderer
    class ChartRenderer
    class WidgetRenderer
    Registry --> Renderer : resolves
    Renderer <|-- DiagramRenderer
    Renderer <|-- ChartRenderer
    Renderer <|-- WidgetRenderer`),
  diagram('research-mindmap', 'Подготовка исследования', 'Карта мыслей',
    'Сгруппируй вопросы, которые команда должна прояснить перед исследованием.',
    `mindmap
      root((Исследование))
        Вопрос
          Гипотеза
          Измеримый результат
        Данные
          Критерии отбора
          Сопоставимые группы
        Проверка
          Контроль качества
          Анализ ошибок
        Выводы
          Ограничения
          Следующий шаг`),
  diagram('release-timeline', 'Хронология одного релиза', 'Лента времени',
    'Покажи, как релиз проходит от прототипа до открытия доступа.',
    `timeline
      title Этапы тестового релиза
      Неделя 1 : Прототип : Разбор обратной связи
      Неделя 2 : Реализация : Проверка схем
      Неделя 3 : Внутренний пилот : Исправления
      Неделя 4 : Релиз : Сбор результатов`),
  diagram('offline-sync', 'Синхронизация заметок', 'Блок-схема',
    'Покажи, что делает приложение с заметкой, если её редактировали в двух окнах.',
    `flowchart TB
    edit["Изменение заметки"] --> local["Сохранить локально"]
    local --> online{"Сеть доступна?"}
    online -->|Нет| queue["Поставить в очередь"]
    online -->|Да| sync["Сверить ревизию"]
    queue --> sync
    sync --> conflict{"Есть конфликт?"}
    conflict -->|Нет| done["Синхронизировать"]
    conflict -->|Да| merge["Показать обе версии"]`),
  chart('weekly-traffic', 'Нагрузка на сервис', 'Линии',
    'Сравни рабочую и тестовую среды за неделю. Данных за пятницу на тестовом стенде нет.',
    { type: 'line', title: 'Вызовы API за неделю', unit: 'тыс. запросов',
      labels: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'],
      series: [{ name: 'Основная среда', data: [14, 17, 15, 20, 25, 16, 13] },
        { name: 'Стенд', data: [4, 6, 8, 7, null, 12, 9] }] }),
  chart('model-latency', 'Задержка двух конфигураций', 'Линии',
    'Сравни задержку по перцентилям в условном нагрузочном тесте.',
    { type: 'line', title: 'Задержка до первого токена', unit: 'мс',
      labels: ['p50', 'p75', 'p90', 'p95', 'p99'],
      series: [{ name: 'Базовая', data: [184, 231, 308, 427, 795] },
        { name: 'С кэшем', data: [91, 123, 170, 214, 398] }] }),
  chart('load-detail', 'Очередь задач в течение дня', 'Линии с масштабом',
    'Покажи дневную нагрузку. Хочу приблизить интервал с самым резким ростом очереди.',
    { type: 'line', title: 'Активные задачи по часам', unit: 'задач',
      labels: ['06:00', '07:00', '08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00',
        '15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00', '22:00', '23:00'],
      series: [{ name: 'Обработка', data: [3, 5, 6, 8, 11, 14, 18, 19, 21, 21, 24, 23, 18, 15, 11, 7, 5, 3] },
        { name: 'Ожидание', data: [0, 0, 0, 1, 1, 2, 5, 6, 7, 16, 29, 22, 16, 10, 5, 2, 1, 0] }] }),
  chart('support-channels', 'Каналы поддержки', 'Столбцы',
    'Сравни число обращений в чат и по почте за пять месяцев.',
    { type: 'bar', title: 'Обращения в поддержку', unit: 'заявок',
      labels: ['Март', 'Апрель', 'Май', 'Июнь', 'Июль'],
      series: [{ name: 'Чат', data: [61, 77, 80, 95, 92] }, { name: 'Почта', data: [48, 52, 45, 37, 42] }] }),
  chart('budget-deltas', 'Отклонения от бюджета', 'Столбцы',
    'Покажи экономию и перерасход по направлениям относительно плана.',
    { type: 'bar', title: 'Факт минус план', unit: 'тыс. ₽',
      labels: ['Инфраструктура', 'Лицензии', 'Исследования', 'Поездки', 'Поддержка'],
      series: [{ name: 'Отклонение', data: [24, -16, 9, -31, 0] }] }),
  chart('library-growth', 'Рост библиотеки документов', 'Площади',
    'Как росла подборка документов в двух разделах за квартал?',
    { type: 'area', title: 'Документы в каталоге', unit: 'шт.',
      labels: ['1 апр', '15 апр', '1 май', '15 май', '1 июн', '15 июн', '30 июн'],
      series: [{ name: 'Исследования', data: [12, 18, 19, 28, 37, 49, 56] },
        { name: 'Инструкции', data: [6, 8, 12, 15, 23, 24, 28] }] }),
  chart('storage-share', 'Чем занято место на диске', 'Круговая',
    'Разложи место на условном диске по категориям и сравни два снимка.',
    { type: 'pie', title: 'Использование диска', unit: 'ГБ',
      labels: ['Медиа', 'Проекты', 'Кэш', 'Документы', 'Архивы'],
      series: [{ name: 'Начало месяца', data: [42, 27, 24, 11, 13] },
        { name: 'Конец месяца', data: [46, 34, 11, 13, 18] }] }),
  chart('study-focus', 'Когда легче сосредоточиться', 'Тепловая карта',
    'Покажи учебный пример дневника фокуса по дням и времени суток.',
    { type: 'heatmap', title: 'Оценка концентрации', unit: 'из 10',
      labels: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'],
      series: [{ name: 'Утро', data: [4, 9, 7, 9, 8, 3, 5] },
        { name: 'День', data: [6, 6, 7, 8, 5, 5, 6] },
        { name: 'Вечер', data: [7, 5, 8, 5, 4, 7, null] }] }),
  chart('build-heatmap', 'Стабильность проверок', 'Тепловая карта',
    'Где на трёх раннерах чаще всего падали учебные сборки?',
    { type: 'heatmap', title: 'Сбойные сборки за день', unit: 'шт.',
      labels: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт'],
      series: [{ name: 'macOS', data: [1, 0, 0, 2, 0] },
        { name: 'Linux', data: [0, 5, 1, 0, 1] }, { name: 'Windows', data: [2, 4, 6, 1, null] }] }),
  chart('image-size', 'Размер файла и время обработки', 'Точки',
    'Сравни время обработки изображений двух форматов при разном размере файла.',
    { type: 'scatter', title: 'Обработка в зависимости от размера файла, МБ', unit: 'мс',
      labels: ['0.3', '0.5', '0.9', '1.2', '1.8', '2.5', '4.1', '6.5'],
      series: [{ name: 'JPEG', data: [40, null, 64, 77, null, 126, 181, 249] },
        { name: 'WebP', data: [27, 34, 49, null, 72, 92, 161, 206] }] }),
  chart('travel-temperatures', 'Погода в пробном наборе', 'Линии',
    'Покажи дневные и ночные температуры, включая дни ниже нуля.',
    { type: 'line', title: 'Недельный температурный профиль', unit: '°C',
      labels: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'],
      series: [{ name: 'День', data: [-2, 0, 3, 4, 3, 0, -3] },
        { name: 'Ночь', data: [-6, -7, -4, -1, 0, -4, -8] }] }),
  chart('survey-votes', 'Результаты опроса', 'Круговая',
    'Покажи предпочтения участников по времени общей встречи.',
    { type: 'pie', title: 'Удобное время для встречи', unit: 'голосов',
      labels: ['10:00', '11:30', '14:00', '16:00'],
      series: [{ name: 'Команда', data: [4, 19, 13, 0] }] }),
  chart('release-stages', 'Из чего складывается релиз', 'Накопительные столбцы',
    'Сравни команды по времени на разработку, ревью и ожидание. Используй горизонтальные столбцы с накоплением.',
    { type: 'bar', horizontal: true, stacked: true, title: 'Дни до релиза', unit: 'дн.',
      labels: ['Платежи', 'Каталог', 'Поиск'],
      series: [{ name: 'Разработка', data: [3, 4, 2] },
        { name: 'Ревью', data: [2, 1, 2] },
        { name: 'Ожидание', data: [4, 3, 2] }] }),
  widget('mortgage', 'Платёж по ипотеке', 'Ипотека',
    'Что будет с платежом за квартиру за 8 млн ₽, если изменить взнос или срок?',
    { template: 'mortgage', priceRub: 8000000, downRub: 2000000, annualPct: 12, years: 20 }),
  widget('mortgage-zero', 'Рассрочка без процентов', 'Ипотека',
    'Сравни нулевую ставку с обычной и проверь, что меняется при полном взносе.',
    { template: 'mortgage', priceRub: 4400000, downRub: 1400000, annualPct: 0, years: 10 }),
  widget('cinema-seats', 'Два места в кинозале', 'Выбор мест',
    'Покажи тестовую схему зала, чтобы я мог сам выбрать два места рядом.',
    { template: 'seats', title: 'Северный ветер', session: '19:30 · Зал 2 · 2D', priceRub: 550, limit: 2,
      rows: ['........', '..xx....', '....x...', '.xx.....', '........'], source: 'Учебный сеанс' }),
  widget('small-venue', 'Места в камерном зале', 'Выбор мест',
    'Найди три свободных места на учебной схеме небольшого зала.',
    { template: 'seats', title: 'Акустический вечер', session: '18:00 · Малый зал', priceRub: 900, limit: 3,
      rows: ['xxx.xxx', 'x..xx.x', '...xx..', '.xx....'], source: 'Учебный сеанс' }),
  widget('trip-budget', 'Бюджет поездки', 'Калькулятор',
    'Посчитай бюджет поездки с учётом дней, расходов на месте и билетов.',
    { template: 'calculator', title: 'Поездка на двоих',
      inputs: [
        { id: 'days', label: 'Длительность', min: 1, max: 30, step: 1, value: 7, unit: 'дн.' },
        { id: 'daily', label: 'Расходы в день', min: 100, max: 20000, step: 100, value: 2400, unit: '₽' },
        { id: 'tickets', label: 'Билеты туда и обратно', min: 0, max: 50000, step: 500, value: 13000, unit: '₽' }
      ], result: { label: 'Сумма поездки', unit: '₽', expression: ['+', ['*', 'days', 'daily'], 'tickets'] } }),
  widget('course-capacity', 'Места на практикуме', 'Калькулятор',
    'Сколько участников поместится, если учитывать число групп и лимит аудитории?',
    { template: 'calculator', title: 'Ёмкость практикума',
      inputs: [
        { id: 'groups', label: 'Число групп', min: 1, max: 10, step: 1, value: 4, unit: 'гр.' },
        { id: 'people', label: 'Участников в группе', min: 1, max: 18, step: 1, value: 8, unit: 'чел.' },
        { id: 'room', label: 'Вместимость зала', min: 1, max: 100, step: 1, value: 24, unit: 'чел.' }
      ], result: { label: 'Доступно мест', unit: 'чел.', expression: ['min', ['*', 'groups', 'people'], 'room'] } }),
  widget('file-cost', 'Стоимость хранения', 'Калькулятор',
    'Оцени, сколько будет стоить хранение копий при условном тарифе.',
    { template: 'calculator', title: 'Архив проекта', source: 'Условный тариф для примера',
      inputs: [
        { id: 'volume', label: 'Размер архива', min: 20, max: 1000, step: 20, value: 240, unit: 'ГБ' },
        { id: 'copies', label: 'Число копий', min: 1, max: 5, step: 1, value: 2, unit: 'шт.' },
        { id: 'rate', label: 'Цена за ГБ в месяц', min: 1, max: 30, step: 1, value: 3, unit: '₽' }
      ], result: { label: 'Расход в месяц', unit: '₽', expression: ['*', ['*', 'volume', 'copies'], 'rate'] } }),
  widget('laptop-choice', 'Ноутбук под разные задачи', 'Сравнение',
    'Сравни три условных ноутбука. Хочу менять критерии в зависимости от задачи.',
    { template: 'compare', title: 'Ноутбук для учёбы и поездок', source: 'Учебные оценки по шкале от 0 до 5',
      criteria: [{ id: 'battery', label: 'Автономность' }, { id: 'weight', label: 'Лёгкость' },
        { id: 'screen', label: 'Экран' }, { id: 'power', label: 'Производительность' }],
      options: [
        { label: 'Компактный', scores: { battery: 5, weight: 5, screen: 3, power: 3 } },
        { label: 'Универсальный', scores: { battery: 4, weight: 4, screen: 4, power: 4 } },
        { label: 'Рабочая станция', scores: { battery: 2, weight: 2, screen: 5, power: 5 } }
      ] }),
  widget('research-choice', 'Где начать исследование', 'Сравнение',
    'Дай сравнить интервью, опрос и анализ журналов по выбранным мной критериям.',
    { template: 'compare', title: 'Метод сбора данных', source: 'Условные оценки для демонстрации',
      criteria: [{ id: 'speed', label: 'Скорость' }, { id: 'depth', label: 'Глубина' },
        { id: 'reach', label: 'Охват' }, { id: 'effort', label: 'Простота запуска' }],
      options: [
        { label: 'Интервью', scores: { speed: 2, depth: 5, reach: 1, effort: 3 } },
        { label: 'Опрос', scores: { speed: 4, depth: 3, reach: 5, effort: 4 } },
        { label: 'Анализ журналов', scores: { speed: 3, depth: 4, reach: 4, effort: 2 } }
      ] }),
  surface('a2ui-travel', 'Маршрут для путешествия', 'Черновик для чата',
    'Собери мои пожелания к поездке. Хочу проверить текст, прежде чем передать его агенту.',
    openSurface('journey', [
      { id: 'root', component: 'Column', children: ['city', 'days', 'direct', 'draft'] },
      { id: 'city', component: 'TextField', label: 'Куда поедем?', value: { '@path': '/city' } },
      { id: 'days', component: 'Slider', label: 'Дней в поездке', min: 1, max: 14, steps: 13, value: { '@path': '/days' } },
      { id: 'direct', component: 'CheckBox', label: 'Только прямые рейсы', value: { '@path': '/direct' } },
      { id: 'draft', component: 'Button', variant: 'primary', child: 'draftText', action: {event: {
        name: 'reply', userMessage: 'Предложи маршрут поездки. Ничего не бронируй.',
        context: {city: {'@path':'/city'}, days: {'@path':'/days'}, direct: {'@path':'/direct'}}
      }} },
      { id: 'draftText', component: 'Text', text: 'Посмотреть запрос' }
    ], {city:'Казань', days:4, direct:true})),
  surface('a2ui-study', 'Мой учебный план', 'Локальное сохранение',
    'Помоги запомнить, что я хочу изучить. Сохрани поля только после нажатия кнопки.',
    openSurface('study', [
      { id:'root', component:'Column', children:['subject','time','practice','save'] },
      { id:'subject', component:'TextField', label:'Тема', value:{'@path':'/topic'} },
      { id:'time', component:'Slider', label:'Минут в день', min:10, max:90, steps:8, value:{'@path':'/minutes'} },
      { id:'practice', component:'CheckBox', label:'Добавить упражнения', value:{'@path':'/practice'} },
      { id:'save', component:'Button', variant:'primary', child:'label', action:{event:{name:'save'}} },
      { id:'label', component:'Text', text:'Сохранить поля' }
    ], {topic:'Архитектура систем',minutes:30,practice:true})),
  surface('a2ui-feedback', 'Форма обратной связи', 'Форма',
    'Покажи форму с оценкой, комментарием и настройкой ответа.',
    openSurface('feedback', [
      { id: 'root', component: 'Card', child: 'body' },
      { id: 'body', component: 'Column', children: ['title', 'grade', 'note', 'contact', 'submit'] },
      { id: 'title', component: 'Text', text: 'Как прошёл практикум?' },
      { id: 'grade', component: 'Slider', label: 'Оценка', min: 1, max: 10, steps: 9, value: { '@path': '/grade' } },
      { id: 'note', component: 'TextField', label: 'Комментарий', value: { '@path': '/note' }, placeholder: 'Что можно улучшить?' },
      { id: 'contact', component: 'CheckBox', label: 'Можно ответить на комментарий', value: { '@path': '/contact' } },
      { id: 'submit', component: 'Button', variant: 'primary', child: 'submit_label', action: { event: { name: 'feedback' } } },
      { id: 'submit_label', component: 'Text', text: 'Проверить отправку' }
    ], { grade: 8, note: '', contact: true })),
  surface('a2ui-choice', 'Настройка подборки', 'Выбор',
    'Дай выбрать формат материалов и темы для следующей подборки.',
    openSurface('reading', [
      { id: 'root', component: 'Card', child: 'body' },
      { id: 'body', component: 'Column', children: ['lead', 'format', 'topics'] },
      { id: 'lead', component: 'Text', text: 'Материалы на следующую неделю' },
      { id: 'format', component: 'ChoicePicker', label: 'Формат', displayStyle: 'chips', variant: 'mutuallyExclusive',
        options: [{ label: 'Обзор', value: 'overview' }, { label: 'Практика', value: 'practice' }, { label: 'Разбор', value: 'review' }],
        value: { '@path': '/format' } },
      { id: 'topics', component: 'ChoicePicker', label: 'Темы', displayStyle: 'checkbox', variant: 'multipleSelection',
        options: [{ label: 'Интерфейсы', value: 'ui' }, { label: 'Аналитика', value: 'analytics' }, { label: 'Архитектура', value: 'architecture' }],
        value: { '@path': '/topics' } }
    ], { format: ['overview'], topics: ['ui', 'architecture'] })),
  surface('a2ui-tabs', 'Карточка исследовательского плана', 'Вкладки',
    'Разложи цель, метод и критерии оценки по вкладкам одной карточки.',
    openSurface('research-plan', [
      { id: 'root', component: 'Card', child: 'body' },
      { id: 'body', component: 'Column', children: ['title', 'tabs'] },
      { id: 'title', component: 'Text', text: 'Как люди читают ответы со схемами' },
      { id: 'tabs', component: 'Tabs', tabs: [
        { title: 'Цель', child: 'goal' }, { title: 'Метод', child: 'method' }, { title: 'Оценка', child: 'measure' }
      ] },
      { id: 'goal', component: 'Text', text: 'Проверить, помогает ли схема быстрее находить связи в сложном ответе.' },
      { id: 'method', component: 'Text', text: 'Дать участникам три задачи на чтение и случайно менять вид ответа.' },
      { id: 'measure', component: 'Text', text: 'Сравнить время до правильного ответа и число пропущенных связей.' }
    ], {})),
  surface('a2ui-update', 'Обновление данных в карточке', 'Поток сообщений',
    'Покажи, как последующие сообщения обновляют уже созданную карточку.',
    [
      openSurface('project', [
        { id: 'root', component: 'Card', child: 'body' },
        { id: 'body', component: 'Column', children: ['title', 'status', 'progress'] },
        { id: 'title', component: 'Text', text: 'Подготовка стенда' },
        { id: 'status', component: 'Text', text: { '@path': '/status' } },
        { id: 'progress', component: 'Slider', label: 'Готовность, %', min: 0, max: 100, steps: 20, value: { '@path': '/progress' } }
      ], { status: 'Сборка началась', progress: 10 }),
      { version: '1.0', updateDataModel: { surfaceId: 'project', path: '/progress', value: 75 } },
      { version: '1.0', updateDataModel: { surfaceId: 'project', path: '/status', value: 'Сборка готова, осталось проверить сценарии.' } }
    ]),
  surface('a2ui-checklist', 'Чек-лист перед публикацией', 'Форма',
    'Собери небольшой чек-лист, где можно отмечать выполненные проверки.',
    openSurface('release-checks', [
      { id: 'root', component: 'Card', child: 'body' },
      { id: 'body', component: 'Column', children: ['title', 'hint', 'checks'] },
      { id: 'title', component: 'Text', text: 'Проверки перед релизом' },
      { id: 'hint', component: 'Text', variant: 'caption', text: 'Отметьте пункты, которые уже прошли.' },
      { id: 'checks', component: 'Column', children: ['theme', 'mobile', 'copy'] },
      { id: 'theme', component: 'CheckBox', label: 'Светлая и тёмная темы', value: { '@path': '/theme' } },
      { id: 'mobile', component: 'CheckBox', label: 'Узкая колонка чата', value: { '@path': '/mobile' } },
      { id: 'copy', component: 'CheckBox', label: 'Копирование исходника', value: { '@path': '/copy' } }
    ], { theme: true, mobile: false, copy: true })),
  visual('visual-agile', 'Agile Week 14 — визуальный конспект', 'Визуальный конспект',
    'Сделай визуальный конспект лекции: методологии Agile как связная система, с карточками, процессом, метриками и сравнением LeSS и SAFe.', {
      v: 1,
      title: 'Agile Week 14 — визуальный конспект',
      subtitle: 'Методологии лекции как связная система: улучшаем команду → управляем изменениями → масштабируем организацию.',
      blocks: [
        { type: 'grid', columns: 3, children: [
          { type: 'card', tone: 'blue', icon: 'target', title: 'Team — Continuous Improvement', text: 'Улучшаем работу одной команды.' },
          { type: 'card', tone: 'purple', icon: 'users', title: 'Change — Change Management', text: 'Помогаем людям принять изменения.' },
          { type: 'card', tone: 'green', icon: 'layers', title: 'Organization — Scaling Agile', text: 'Координируем множество команд.' },
        ] },
        { type: 'heading', text: '1. Continuous Process Improvement' },
        { type: 'metrics', columns: 2, items: [
          { label: 'Cycle Time', value: '12', unit: 'дней' },
          { label: 'Время ожидания', value: '58,3', unit: '%', tone: 'amber', caption: '7 из 12 дней задача не находилась в работе' },
        ] },
        { type: 'card', title: 'Где на самом деле уходит время', children: [
          { type: 'segments', items: [
            { label: 'Build', value: 3, display: '3 д', tone: 'green' },
            { label: 'Queue', value: 4, display: '4 д', tone: 'amber' },
            { label: 'Review', value: 1, display: '1 д', tone: 'blue' },
            { label: 'Blocked', value: 3, display: '3 д', tone: 'rose' },
            { label: 'Test', value: 1, display: '1 д', tone: 'purple' },
          ], caption: 'Работа — 5 дней, ожидание — 7 дней. Сначала оптимизируем очереди и блокировки.' },
        ] },
        { type: 'grid', columns: 2, children: [
          { type: 'card', tone: 'blue', icon: 'loop', title: 'PDCA', children: [
            { type: 'process', items: [
              { title: 'Plan', text: 'Сформулировать гипотезу и метрику', tone: 'blue' },
              { title: 'Do', text: 'Провести небольшой эксперимент', tone: 'blue' },
              { title: 'Check', text: 'Сравнить результат с базовой линией', tone: 'blue' },
              { title: 'Act', text: 'Закрепить практику или скорректировать гипотезу', tone: 'blue' },
            ] },
          ] },
          { type: 'card', tone: 'green', icon: 'target', title: '5 Whys', children: [
            { type: 'process', items: [
              { title: 'Задачи доставляются медленно', tone: 'green' },
              { title: 'PR долго ждут code review', tone: 'green' },
              { title: 'Доступен только один ревьюер', tone: 'green' },
              { title: 'Нет парной работы и общего владения кодом', tone: 'green' },
            ] },
            { type: 'note', text: 'Цель — не придумать объяснение, а проверить первопричину фактами.' },
          ] },
        ] },
        { type: 'heading', text: '2. Retrospectives' },
        { type: 'grid', columns: 2, children: [
          { type: 'card', tone: 'purple', icon: 'users', title: '4Ls', text: '**Liked · Learned · Lacked · Longed for.** Помогает увидеть опыт и неудовлетворённые потребности команды.' },
          { type: 'card', title: 'Sailboat Retrospective', children: [
            { type: 'svg', label: 'Sailboat retrospective: ветер, остров, якорь и риски', svg: sailboat },
          ] },
        ] },
        { type: 'callout', tone: 'amber', icon: 'shield', title: 'Psychological Safety', text: 'Обсуждаем, что позволило возникнуть проблеме, а не кто в ней виноват.' },
        { type: 'heading', text: '3. Change Management — ADKAR' },
        { type: 'process', items: [
          { title: 'Awareness', label: 'Зачем нужны изменения?', text: 'Показать проблему и статистику дефектов', tone: 'blue' },
          { title: 'Desire', label: 'Хочу ли я участвовать?', text: 'Вовлечь сотрудников в создание пилота', tone: 'purple' },
          { title: 'Knowledge', label: 'Знаю ли я, как это делать?', text: 'Провести workshop и показать примеры', tone: 'green' },
          { title: 'Ability', label: 'Могу ли я применять знания?', text: 'Выделить время и организовать pairing', tone: 'amber' },
          { title: 'Reinforcement', label: 'Как сохранить привычку?', text: 'Регулярно проверять результаты', tone: 'rose' },
        ] },
        { type: 'heading', text: '4. LeSS vs. SAFe' },
        { type: 'table', caption: 'Сравнение подходов к масштабированию', columns: ['Критерий', 'LeSS', 'SAFe'], rows: [
          ['Центр организации', 'Один продукт', 'Value Streams / ART'],
          ['Синхронизация', 'Общий Sprint', 'Planning Interval'],
          ['Координация', 'Прямое общение', 'Формализованные механизмы'],
          ['Основная идея', 'Сократить зависимости', 'Управлять зависимостями'],
          ['Основной риск', 'Сопротивление реорганизации', 'Бюрократия'],
        ] },
        { type: 'grid', columns: 2, children: [
          { type: 'card', icon: 'chart', title: 'Проверяемая гипотеза', text: '**Review wait: 3,2 → 1 день.** Cycle Time изменился с 12 до 11 дней, но внешние блокировки выросли с 3 до 5 дней.' },
          { type: 'card', tone: 'green', icon: 'spark', title: 'Главная мысль', text: '**Measure → Reflect → Adopt → Scale → Learn.** Локальное улучшение не обязательно улучшает весь процесс.' },
        ] },
      ],
      footer: 'Демонстрационный конспект: данные иллюстративные, собрано для проверки визуального формата.',
    }),
  visual('visual-retro', 'Sailboat retrospective с голосованием', 'Ретроспектива',
    'Проведи ретроспективу в стиле Sailboat: нарисуй лодку, дай три голоса за улучшения и чек-лист договорённостей.', {
      v: 1,
      title: 'Sailboat retrospective',
      subtitle: 'Цель спринта — сократить время ожидания review, не ухудшив предсказуемость поставки.',
      blocks: [
        { type: 'card', children: [
          { type: 'svg', label: 'Sailboat retrospective: ветер, остров, якорь и риски', svg: sailboat, caption: 'Ветер — автотесты. Цель — delivery за 5 дней. Якорь — очередь review. Риски — внешние API.' },
        ] },
        { type: 'grid', columns: 2, children: [
          { type: 'card', children: [
            { type: 'vote', title: 'Что улучшить первым?', maxVotes: 3, caption: 'Три голоса на участника. Выбор локальный и никуда не отправляется.',
              options: [
                { label: 'Очередь code review', votes: 6, tone: 'blue' },
                { label: 'Нестабильный staging', votes: 4, tone: 'amber' },
                { label: 'Слишком много встреч', votes: 2, tone: 'rose' },
              ] },
          ] },
          { type: 'card', children: [
            { type: 'checklist', title: 'Договорённости на спринт', items: [
              { text: 'Ротация ревьюеров', done: true },
              { text: 'WIP-лимит 3 на очередь review', done: false },
              { text: 'Обновить Definition of Done', done: false },
              { text: 'Проверить метрику через две недели', done: false },
            ] },
            { type: 'note', text: 'Отметки сохраняются только в этом браузере.' },
          ] },
        ] },
        { type: 'callout', tone: 'green', icon: 'bulb', title: 'Ключевая мысль', text: 'Ретроспектива полезна, когда заканчивается **измеримым экспериментом**, а не списком пожеланий.' },
      ],
      footer: 'Демонстрация локального голосования и чек-листа. Без сетевых запросов и внешних действий.',
    }),
  visual('visual-plan', 'План запуска: от гипотезы к результату', 'План и метрики',
    'Покажи план запуска функции: метрики, горизонтальные столбцы, этапы и таблицу рисков.', {
      v: 1,
      title: 'План запуска: от гипотезы к результату',
      subtitle: 'Один экран для защиты плана: какую проблему решаем, как измерим и что может пойти не так.',
      blocks: [
        { type: 'metrics', columns: 3, items: [
          { label: 'Целевой цикл', value: '5', unit: 'дней', caption: 'Сейчас 12 дней' },
          { label: 'Пилот', value: '2', unit: 'команды', caption: '6 недель' },
          { label: 'Риск', value: 'средний', tone: 'amber', caption: 'Зависит от внешнего API' },
        ] },
        { type: 'card', children: [
          { type: 'bars', title: 'Ожидаемое сокращение цикла по этапам', items: [
            { label: 'Очередь review', value: 4, display: '−4 дня', tone: 'amber' },
            { label: 'Ручные проверки', value: 2, display: '−2 дня', tone: 'blue' },
            { label: 'Повторные релизы', value: 1, display: '−1 день', tone: 'green' },
          ], caption: 'Иллюстративная оценка по данным пилота.' },
        ] },
        { type: 'grid', columns: 3, children: [
          { type: 'card', tone: 'blue', icon: 'flag', title: '01 · Diagnose', text: 'Найти источники зависимостей и измерить базовую линию.' },
          { type: 'card', tone: 'purple', icon: 'layers', title: '02 · Simplify', text: 'Улучшить границы команд и контракты API.' },
          { type: 'card', tone: 'green', icon: 'check', title: '03 · Scale', text: 'Расширить практику после подтверждённого результата.' },
        ] },
        { type: 'table', caption: 'Риски пилота', columns: ['Риск', 'Сигнал', 'Ответ'], rows: [
          ['Узкое место переместилось', 'Внешние блокировки растут', 'Расширить границы улучшения'],
          ['Формальная отчётность', 'Отчёты есть, поведение не меняется', 'Сократить набор метрик'],
          ['Зависимость от одного эксперта', 'Ревью снова ждёт одного человека', 'Ротация и парная работа'],
        ] },
        { type: 'callout', tone: 'amber', icon: 'bulb', title: 'Что проверить первым', text: 'Не скорость написания кода, а **очереди и блокировки** — именно они съедают 58% цикла.' },
      ],
      footer: 'Демонстрационный план. Числа иллюстративные.',
    }),
];
