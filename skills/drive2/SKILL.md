---
name: drive2
description: Use when looking up real-world car owner experience, DIY repair guides, OBD fault code discussions, retrofits, maintenance logs, parts numbers, or reading DRIVE2 (drive2.ru) posts, car profiles, and logbooks via the local `drive2` CLI (powered by obscura, zero login).
---

# drive2

Локальный CLI без авторизации для работы с DRIVE2 (`drive2.ru`) поверх `obscura --stealth`.

- Бинарь: `drive2` в `PATH` (`~/.local/bin/drive2` → `~/Source/repos/toolbox/lib/drive2/main.ts`)
- Справка: `drive2 --help`
- Состояние и кэш (10 мин TTL для лент/постов, 6–24 ч для справочников): `~/.local/state/drive2/` (`DRIVE2_STATE_DIR`)
- **Важно про поиск:** нативный `drive2.ru/search/` закрыт за авторизацией, поэтому `drive2` работает по публичным разделам без логина: каталог `/cars/`, бортжурналы `/experience/<brand>/<model|gen>/` (107 рубрик + фильтры по двигателю/КПП/приводу + сортировка + клиентский `--grep` по нескольким страницам), чтение любых постов `/l/`, `/b/`, `/c/` с комментариями и фото, и профили машин `/r/...` с их бортжурналами.

## Основные команды

| Задача | Команда |
|---|---|
| Список марок / моделей / поколений | `drive2 cars [brand] [model] [gen]` |
| Бортжурналы модели/поколения | `drive2 exp <brand> [model] [gen] [--topic ...] [--sort likes\|comments\|new] [--grep "..."]` |
| Читать пост + комментарии | `drive2 read <url\|id> [--no-comments] [--max-comments N] [--fetch-images N]` |
| Карточка машины + её БЖ | `drive2 car <url> [--grep "..."] [--pages N] [--no-logbook]` |
| Справочник 107 рубрик (офлайн) | `drive2 topics [фильтр]` |
| Авто-роутинг по прямой ссылке | `drive2 https://www.drive2.ru/l/680653224004292855/` |

## Типовые сценарии

### 1. Найти опыт/отчёты по конкретной проблеме на модели
Сначала сузь поколение и рубрику (`--topic`), затем отфильтруй `--grep` (запятая = И, `|` = ИЛИ, регистронезависимо, `ё→е`). При `--grep` по умолчанию сканируется 3 страницы (`--pages` до 10):
```bash
# Узнать точные поколения (если не уверен в названии)
drive2 cars skoda octavia

# Замена масла / проблемы DSG на Octavia A7, топ по лайкам
drive2 exp skoda octavia a7 --topic dsg --sort likes --grep "масло|сцеплен|мехатроник" --pages 5

# Ошибки и диагностика по коду/симптому
drive2 exp skoda octavia a7 --topic диагностика --grep "P2015|P0135|лямбда" --pages 5

# Несколько рубрик сразу + фильтр по мотору/КПП
drive2 exp skoda octavia a7 --topic "свечи,моторное масло" --engine бензин --transmission робот --sort likes
```

### 2. Прочитать конкретную запись и комментарии
Комментарии часто содержат реальные партномера, поправки и отзывы спустя годы пробега:
```bash
drive2 read 680653224004292855
drive2 read https://www.drive2.ru/l/680653224004292855/ --max-comments 0
drive2 read 680653224004292855 --fetch-images 3 -o json
```
Для осмотра фотографий из поста используй `--fetch-images N -o json` и читай сохранённые файлы из `images[].localPath` через `read_file`.

### 3. Изучить машину и её бортжурнал
```bash
drive2 car https://www.drive2.ru/r/skoda/octavia/1543513/ --grep "шумоизоляция|акустик" --pages 5
```

### 4. Пайплайны и JSON
Все команды поддерживают `-o text|markdown|json|jsonl` (и алиасы `--json`, `--jsonl`, `--markdown`):
```bash
drive2 exp skoda octavia a7 --topic чип --sort likes --limit 5 --jsonl
```

## Поведение транспорта (`obscura`)

- По умолчанию запросы идут через `obscura --stealth fetch --dump original` (~200 мс, браузерный TLS-отпечаток + общий `--storage-dir` в `~/.local/state/drive2/obscura`).
- Если страница вернула JS-челлендж или пустую оболочку, `drive2` автоматически повторяет запрос с полным рендером JS (`obscura --stealth fetch --dump html --wait-until networkidle2`). Принудительный JS-рендер: `--render`.
- Уважай сайт: не ставь `--pages 10` без нужды и не сбрасывай `--delay 400` в ноль; кэш включён по умолчанию (сброс: `--no-cache`).
- Всегда отдавай пользователю кликабельный оригинальный URL записи/машины на `drive2.ru`.
