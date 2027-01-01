import { describe, expect, test } from "bun:test";
import { decodeEntities, htmlToMarkdown, parseHtml } from "./html.ts";
import {
	matchCatalogItem,
	matchesGrep,
	parseBrands,
	parseCarProfile,
	parseCatalogCars,
	parseFeed,
	parseGenerations,
	parseModels,
	parsePartDetail,
	parsePartsSearch,
	parsePost,
	parseYahooSearch,
} from "./parsers.ts";
import { resolveTopic, searchTopics } from "./topics.ts";

describe("html helpers", () => {
	test("decodes named, decimal, hex, and Cyrillic HTML5 entities", () => {
		expect(decodeEntities("129&#xA0;500&nbsp;км &mdash; &laquo;Октавия&raquo; &#128293;")).toBe(
			"129 500 км — «Октавия» 🔥",
		);
		expect(
			decodeEntities("&Pcy;&iecy;&rcy;&vcy;&acy;&yacy; &lcy;&yacy;&mcy;&bcy;&dcy;&acy;"),
		).toBe("Первая лямбда");
	});

	test("converts DRIVE2 post HTML with figure and links to markdown", () => {
		const root = parseHtml(`
			<div itemprop="articleBody">
				<p><b>Замена лямбды</b><br />Ошибка <a href="/parts/obd-2/p0135/CgKf">P0135</a>.</p>
				<figure class="c-post__pic">
					<a href="https://a1.drive-data.ru/abc-1920.jpg">
						<img src="https://a1.drive-data.ru/abc-960.jpg" alt="Ошибка" />
					</a>
					<figcaption class="c-post__desc">Скан Васей</figcaption>
				</figure>
			</div>
		`);
		const md = htmlToMarkdown(root);
		expect(md).toContain("**Замена лямбды**");
		expect(md).toContain("[P0135](https://www.drive2.ru/parts/obd-2/p0135/CgKf)");
		expect(md).toContain("![Скан Васей](https://a1.drive-data.ru/abc-1920.jpg)");
		expect(md).toContain("*Скан Васей*");
	});
});

describe("topics & grep", () => {
	test("resolves Russian names, aliases, and numeric IDs", () => {
		expect(resolveTopic("dsg")?.name).toBe("Роботизированная коробка");
		expect(resolveTopic("дсг")?.id).toBe("739456480247283780");
		expect(resolveTopic("чип")?.name).toBe("Чип-тюнинг");
		expect(resolveTopic("тормозные")?.name).toBe("Тормозные диски");
		expect(resolveTopic("739456480247283784")?.name).toBe("Свечи");
		expect(searchTopics("тормоз").length).toBeGreaterThanOrEqual(2);
	});

	test("matchesGrep supports AND commas, OR pipes, and ё->е folding", () => {
		expect(matchesGrep("Замена масла в DSG7 на Октавии", "dsg|робот,масл")).toBe(true);
		expect(matchesGrep("Замена сцепления в роботе", "dsg|робот,масл")).toBe(false);
		expect(matchesGrep("Щётки стеклоочистителя", "щетки")).toBe(true);
	});
});

describe("catalog parsers", () => {
	test("parses brands, models, generations, and catalog cars", () => {
		const brands = parseBrands(
			`<a href="/cars/skoda/">Skoda</a><a href="/cars/audi/">Audi</a><a href="/cars/skoda/octavia/">Octavia</a>`,
		);
		expect(brands.map((b) => b.slug)).toEqual(["audi", "skoda"]);

		const models = parseModels(
			`<a href="/cars/skoda/octavia/m2473/">Octavia</a><a href="/cars/skoda/kodiaq/m555/">Kodiaq</a>`,
			"skoda",
		);
		expect(models).toHaveLength(2);
		expect(matchCatalogItem(models, "octavia")?.id).toBe("m2473");

		const gens = parseGenerations(`
			<a class="c-gens__item" href="/cars/skoda/octavia/g4178/">Octavia A5 Mk2 2004</a>
			<a class="c-gens__item" href="/cars/skoda/octavia/g4179/">Octavia A7 Mk3 2012</a>
		`);
		expect(gens).toHaveLength(2);
		expect(gens[1]).toEqual({
			id: "g4179",
			name: "Octavia A7 Mk3",
			year: "2012",
			url: "https://www.drive2.ru/cars/skoda/octavia/g4179/",
		});
		expect(matchCatalogItem(gens, "a7")?.id).toBe("g4179");

		const cars = parseCatalogCars(`
			<div class="c-car-card-sa">
				<a class="u-link-area" href="/r/skoda/octavia/719112491476456226/"></a>
				<img src="https://a1.drive-data.ru/car-480.jpg" />
				<span class="c-car-title">Skoda Octavia White Cricket</span>
				<div class="c-car-card-sa__owner"><a href="/users/sobolevv/">sobolevv</a></div>
				<div class="c-car-card-sa__location">Москва, Россия</div>
			</div>
		`);
		expect(cars).toHaveLength(1);
		expect(cars[0]?.owner).toBe("sobolevv");
		expect(cars[0]?.location).toBe("Москва, Россия");
	});
});

describe("feed, post, and car parsers", () => {
	test("parses experience feed cards and pagination", () => {
		const html = `
			<main>
				<h1>Роботизированная коробка Skoda Octavia A7 Mk3</h1>
				<div class="c-block-card">
					<a class="c-car-title" href="/r/skoda/octavia/12345/">Skoda Octavia Turbo</a>
					<a class="c-username" href="/users/upman/">UpMan</a>
					<div class="c-author__date">2 дня</div>
					<div class="c-post-preview">
						<a class="c-preview-pic" href="/l/751785579007456694/">
							<img src="https://a1.drive-data.ru/t-480.jpg" />
							<div class="c-corner-counter">13</div>
						</a>
						<div class="c-post-preview__title">
							<a href="/l/751785579007456694/">Замена масла DSG DQ200</a>
						</div>
						<div class="c-post-preview__lead">
							Поменял масло в механической части… <button>Читать дальше</button>
						</div>
						<like-button uid="751785579007456694" count="42"></like-button>
						<a class="js-commentscounter" href="/l/751785579007456694/#comments">11</a>
					</div>
				</div>
				<nav class="c-pager">
					<a class="next" rel="next" href="/experience/skoda/g4179?to=99999#results">Следующие</a>
				</nav>
			</main>
		`;
		const feed = parseFeed(html);
		expect(feed.items).toHaveLength(1);
		expect(feed.items[0]?.id).toBe("751785579007456694");
		expect(feed.items[0]?.likes).toBe(42);
		expect(feed.items[0]?.comments).toBe(11);
		expect(feed.items[0]?.photosCount).toBe(13);
		expect(feed.items[0]?.snippet).toBe("Поменял масло в механической части…");
		expect(feed.items[0]?.car?.title).toBe("Skoda Octavia Turbo");
		expect(feed.nextUrl).toBe("https://www.drive2.ru/experience/skoda/g4179?to=99999#results");
	});

	test("parses full post with metadata, parts, images, and nested comments", () => {
		const html = `
			<div class="l-page-main">
				<a class="c-car-title" href="/r/skoda/kodiaq/670114/">Skoda Kodiaq Котик 2.0</a>
				<div class="c-container-card">
					<a href="/r/skoda/kodiaq/670114/">Бензин 2.0 л (178 л. с.), робот, полный, 2018</a>
				</div>
				<h1>Замена лямбда-зонда 1</h1>
				<div class="c-user-mcard">
					<a class="c-username" href="/users/kostachee/"><span itemprop="name">kostachee</span></a>
					<div class="c-user-mcard__meta">7 июня 2024</div>
				</div>
				<div class="c-post__body">
					<div itemprop="articleBody">
						<p>Ошибка <a href="/parts/obd-2/p0135/CgKf">P0135</a> устранена.</p>
						<figure class="c-post__pic">
							<a href="https://a1.drive-data.ru/img-1920.jpg">
								<img src="https://a1.drive-data.ru/img-960.jpg" alt="Ошибка" />
							</a>
							<figcaption class="c-post__desc">Лог ошибок</figcaption>
						</figure>
					</div>
				</div>
				<div class="c-post__info">
					<span class="c-post__cost">Цена вопроса: 10 000 ₽</span>
					<span class="c-post__mileage">Пробег: 129&#xA0;500 км</span>
				</div>
				<like-button kind="cjr" count="57"></like-button>
				<a class="js-commentscounter" href="#comments">2</a>
				<div class="c-comments">
					<div id="a101" class="c-comment" data-role="comment">
						<div class="c-user-mcard">
							<a class="c-username" href="/users/defim1/"><span itemprop="name">defim1</span></a>
							<div class="c-user-mcard__meta">Я езжу на Lada Vesta</div>
						</div>
						<emoji-zoom data-slot="comment.text"><p>Помогло?</p></emoji-zoom>
						<like-button kind="cmnt" count="3"></like-button>
						<a itemprop="datePublished" content="2026-01-30T21:59" data-tt="30 января 2026">30 янв</a>
					</div>
					<div id="a102" class="c-comment c-comment--reply" data-role="comment">
						<div class="c-user-mcard">
							<a class="c-username" href="/users/kostachee/"><span itemprop="name">kostachee</span></a>
						</div>
						<emoji-zoom data-slot="comment.text"><p>Да, всё отлично!</p></emoji-zoom>
						<like-button kind="cmnt"></like-button>
					</div>
				</div>
			</div>
		`;
		const post = parsePost(html, "https://www.drive2.ru/l/680653224004292855/");
		expect(post.id).toBe("680653224004292855");
		expect(post.kind).toBe("logbook");
		expect(post.author?.name).toBe("kostachee");
		expect(post.car?.specs).toContain("Бензин 2.0 л");
		expect(post.cost).toBe("Цена вопроса: 10 000 ₽");
		expect(post.mileage).toBe("Пробег: 129 500 км");
		expect(post.likes).toBe(57);
		expect(post.parts).toEqual([
			{ name: "P0135", url: "https://www.drive2.ru/parts/obd-2/p0135/CgKf" },
		]);
		expect(post.images).toHaveLength(1);
		expect(post.images[0]?.url).toBe("https://a1.drive-data.ru/img-1920.jpg");
		expect(post.comments).toHaveLength(2);
		expect(post.comments[0]?.isReply).toBe(false);
		expect(post.comments[0]?.likes).toBe(3);
		expect(post.comments[1]?.isReply).toBe(true);
	});

	test("parses car profile metadata", () => {
		const html = `
			<h1><span class="x-secondary-color">Бывшая — </span>Skoda Octavia -= Кохейлан =-</h1>
			<a class="c-username" href="/users/owner1/">owner1</a>
			<div class="c-car-desc">
				<a itemprop="reviewsUrl" href="/cars/skoda/octavia/g4179/"></a>
				<meta itemprop="brand" content="Skoda" />
				<meta itemprop="model" content="Octavia" />
				<meta itemprop="prodyear" content="2015" />
				<meta itemprop="displacement" content="1.8" />
				<meta itemprop="horsePower" content="180" />
				<meta itemprop="engineType" content="бензиновый" />
				<meta itemprop="transmission" content="Роботизированная коробка передач" />
				<div itemprop="reviewBody"><p>Приветствую в БЖ!</p></div>
			</div>
		`;
		const car = parseCarProfile(html, "https://www.drive2.ru/r/skoda/octavia/1543513/");
		expect(car.id).toBe("1543513");
		expect(car.isFormer).toBe(true);
		expect(car.title).toBe("Skoda Octavia -= Кохейлан =-");
		expect(car.specs.horsePower).toBe("180");
		expect(car.logbookUrl).toBe("https://www.drive2.ru/r/skoda/octavia/1543513/logbook/");
		expect(car.descriptionMarkdown).toBe("Приветствую в БЖ!");
	});

	test("parses Yahoo search results with RU redirect and Cyrillic entities", () => {
		const html = `
			<div id="web">
				<div class="dd fst algo algo-sr">
					<a data-matarget="algo" href="https://rd.search.yahoo.com/RV=2/RU=https%3a%2f%2fwww.drive2.ru%2fl%2f735005657178069373%2f/RK=0/RS=abc">
						<h3 class="title">&Pcy;&iecy;&rcy;&vcy;&acy;&yacy; &lcy;&yacy;&mcy;&bcy;&dcy;&acy; &mdash; Skoda Octavia A7</h3>
					</a>
					<div class="compText"><p><span class="fc-smoke">Jun 3, 2026 · </span>Ищу способ понять, умирает ли <b>лямбда</b>.</p></div>
				</div>
				<a class="next" href="https://search.yahoo.com/search?p=test&amp;b=8">Next</a>
			</div>
		`;
		const page = parseYahooSearch(html);
		expect(page.items).toHaveLength(1);
		expect(page.items[0]?.id).toBe("735005657178069373");
		expect(page.items[0]?.kind).toBe("logbook");
		expect(page.items[0]?.url).toBe("https://www.drive2.ru/l/735005657178069373/");
		expect(page.items[0]?.title).toBe("Первая лямбда — Skoda Octavia A7");
		expect(page.items[0]?.date).toBe("Jun 3, 2026");
		expect(page.items[0]?.snippet).toBe("Ищу способ понять, умирает ли лямбда.");
		expect(page.nextUrl).toBe("https://search.yahoo.com/search?p=test&b=8");
	});

	test("parses DRIVE2 /parts search and part detail mentions", () => {
		const searchHtml = `
			<a class="x-box c-search-item" href="/parts/obd-2/p0135/CgKfAEAAO8w">
				<h3>P0135 Нагреватель датчика кислорода</h3>
				<div class="c-search-item__subtitle">Артикул P0135</div>
				<div class="c-search-item__body">Производитель OBD-II</div>
			</a>
		`;
		const hits = parsePartsSearch(searchHtml);
		expect(hits).toHaveLength(1);
		expect(hits[0]?.url).toBe("https://www.drive2.ru/parts/obd-2/p0135/CgKfAEAAO8w");

		const detailHtml = `
			<h1>P0135 Нагреватель датчика кислорода</h1>
			<div class="c-post-card">
				<div class="c-post-card__caption"><a href="/l/646682712752541662/">Лямбда-зонд и электрика</a></div>
				<div class="c-post-card__category">Skoda Octavia A7</div>
				<like-button count="14"></like-button>
				<a href="/l/646682712752541662/#comments">5</a>
				<a class="c-post-card__date" data-tt="10 мая 2023">3 года</a>
			</div>
		`;
		const det = parsePartDetail(detailHtml, "https://www.drive2.ru/parts/obd-2/p0135/CgKfAEAAO8w");
		expect(det.mentions).toHaveLength(1);
		expect(det.mentions[0]?.id).toBe("646682712752541662");
		expect(det.mentions[0]?.likes).toBe(14);
		expect(det.mentions[0]?.comments).toBe(5);
		expect(det.mentions[0]?.category).toBe("Skoda Octavia A7");
	});
});
