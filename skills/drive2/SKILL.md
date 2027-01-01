---
name: drive2
description: Use when looking up real-world car owner experience, DIY repair guides, OBD fault code discussions, retrofits, maintenance logs, parts numbers, or reading DRIVE2 (drive2.ru) posts, car profiles, and logbooks via the local `drive2` CLI (powered by obscura, zero login).
---

# drive2

Локальный CLI без авторизации для поиска и чтения DRIVE2 (`drive2.ru`) поверх `obscura --stealth`.

- Бинарь: `drive2` в `PATH` (`~/.local/bin/drive2` → `~/Source/repos/toolbox/lib/drive2/main.ts`)
- Справка: `drive2 --help`
- Состояние и кэш (10–15 мин TTL для поиска/постов, 6–24 ч для каталога): `~/.local/state/drive2/` (`DRIVE2_STATE_DIR`)

## Основные команды

| Задача | Команда |
|---|---|
| Полнотекстовый поиск по всему DRIVE2 | `drive2 search "<запрос>" [--kind logbook\|blog\|community\|car\|parts] [--pages N] [--limit N]` (или просто `drive2 "<запрос>"`) |
| Поиск по OEM-артикулу или OBD-2 коду | `drive2 part <код\|артикул\|URL> [--grep "<авто>"] [--list]` |
| Читать пост + комментарии | `drive2 read <url\|id> [--no-comments] [--max-comments N] [--fetch-images N]` |
| Карточка машины + её БЖ | `drive2 car <url> [--grep "..."] [--pages N] [--no-logbook]` |
| Лента БЖ модели по рубрике/топу | `drive2 exp <brand> [model] [gen] [--topic ...] [--sort likes\|comments\|new]` |
| Каталог марок / моделей / поколений | `drive2 cars [brand] [model] [gen]` |
| Справочник 107 рубрик (офлайн) | `drive2 topics [фильтр]` |
| Авто-роутинг по прямой ссылке | `drive2 https://www.drive2.ru/l/680653224004292855/` |

## Правильный воркфлоу

1. **Искать по теме/симптому/проблеме — всегда через `drive2 search` (или `drive2 "<запрос>"`)!**
   Нативный `drive2.ru/search/` закрыт за логином, поэтому `drive2 search` ищет по полному индексу `site:drive2.ru` через Yahoo + `obscura --stealth` (быстро, без логина и капчи). **Не** используй `drive2 exp --grep` для поиска редкой темы: `exp` просматривает только последние N страниц хронологической ленты.
   ```bash
   drive2 "skoda octavia a7 лямбда"
   drive2 search "skoda octavia a7 P2015" --kind logbook --pages 2 --limit 15
   drive2 search "skoda octavia a7 замена масла dsg" --json
   ```
2. **Искать по конкретному OEM-номеру или OBD-2 ошибке — через `drive2 part` (и при желании дополнить `drive2 search`):**
   ```bash
   drive2 part P0135 --grep skoda
   drive2 part 06K105266J
   ```
3. **Смотреть свежие или самые залайканные посты по рубрике модели — через `drive2 exp`:**
   ```bash
   drive2 exp skoda octavia a7 --topic dsg --sort likes --limit 10
   drive2 exp skoda octavia a7 --topic "свечи,моторное масло" --engine бензин --transmission робот
   ```
4. **Читать найденные посты с комментариями и фото — через `drive2 read`:**
   ```bash
   drive2 read 735005657178069373
   drive2 read 680653224004292855 --max-comments 0 --fetch-images 3 -o json
   ```
   Комментарии часто содержат проверенные партномера и отзывы спустя 20–50к пробега. Для осмотра фото читай `images[].localPath` через `read_file`.

## Правила

- Все команды поддерживают `-o text|markdown|json|jsonl` (`--json`, `--jsonl`, `--markdown`).
- Всегда отдавай пользователю кликабельный оригинальный URL на `drive2.ru`.
- Не сбрасывай `--delay 400` в 0 и не листай лишние страницы без нужды; кэш включён по умолчанию (`--no-cache` для принудительного обновления).
