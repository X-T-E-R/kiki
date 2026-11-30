> *Topluluk çevirisi (0.7.0 ile senkronize). Resmî güncel belgeler: [English](../../README.md) · [简体中文](../../README.zh-CN.md). Kurulum komutları veya sürüm ayrıntıları farklılık gösterirse İngilizce README dosyasını esas alın — çeviri PR'ları memnuniyetle karşılanır.*

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../public/assets/banner-dark.svg">
  <img src="../public/assets/banner-light.svg" alt="Kiki — Yerel Çok Modelli Ajan Çalışma Tezgâhı" width="720">
</picture>

[![Release](https://img.shields.io/github/v/release/X-T-E-R/kiki?include_prereleases&label=release&color=c8401a)](https://github.com/X-T-E-R/kiki/releases) [![npm](https://img.shields.io/npm/v/kiki-agent?label=npm&color=4b453e)](https://www.npmjs.com/package/kiki-agent) [![License: MIT](https://img.shields.io/badge/license-MIT-1d4d6d)](../../LICENSE)

[İndir](#buradan-başlayın) · [Belgeler](https://x-t-e-r.github.io/kiki/en/) · [Eklentiler](https://github.com/X-T-E-R/kiki-plugins) · [Tarifler](https://github.com/X-T-E-R/kiki-recipes) · [Ekran görüntüsü turu](../gallery/gallery.en.md) · [Sorunlar](https://github.com/X-T-E-R/kiki/issues)

[English](../../README.md) · [简体中文](../../README.zh-CN.md) · Türkçe

</div>

**Tek bir görev, birden fazla model — masaüstünüzde, terminalinizde, tarayıcınızda ve telefonunuzda.** Kiki, açık kaynaklı (MIT) ve yerel öncelikli bir ajan çalışma tezgâhıdır: aynı oturumda Kimi, Claude, GPT ve Gemini genelinde alt ajanlar çalıştırın; gerçek telefonları, masaüstlerini, sanal makineleri ve Office dosyalarını yönetin.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../public/shots/theme-dark/hero-workbench.en.dark.png">
  <img src="../public/shots/index/hero-workbench.en.png" alt="Kiki çalışma tezgâhı: gönderdiği alt ajanlar, aktif hedef ve sıradaki bir mesajla ana oturum (örnek görünüm).">
</picture>

## Neden Kiki

| Alan | Neler sunar | Ayrıntılar |
| --- | --- | --- |
| **Çok sağlayıcılı filo ve Tarifler** | Kimi, Anthropic, OpenAI/Codex, Gemini, Vertex AI, GitHub Copilot ve ChatGPT modellerini tek dağıtım ağacında birlikte çalıştırın; her modeli [Tarifler](https://github.com/X-T-E-R/kiki-recipes) ve düz Markdown ajan profilleriyle bir kez ayarlayın. | [Çalışma tezgâhı](https://x-t-e-r.github.io/kiki/en/features/workbench) · [Tarifler](https://x-t-e-r.github.io/kiki/en/customization/recipes) |
| **Gerçek cihaz ve uzak GUI kontrolü** | Resmî eklentiler fiziksel Android/iOS telefonları (sıcak `scrcpy` ile `kiki-phone`), yerel çoklu-DPI masaüstlerini (`kiki-cua`) ve UU Remote / Proxmox VE / VNC masaüstlerini (`kiki-uu-remote`) 60 fps kalıcı önizleme (`0ms` yeniden açılış) ve İnsan Devralma (Human Takeover) korumasıyla yönetir. | [Tarayıcı ve bilgisayar](https://x-t-e-r.github.io/kiki/en/features/browser-and-computer) · [Eklentiler](https://github.com/X-T-E-R/kiki-plugins) |
| **Cihazlar arası, yerel öncelikli** | Electron 44 masaüstü, `kiki` TUI, `kiki web`, çift kipli Android (PC'ye LAN / E2EE `kiki-relay` ile bağlanın veya dahili Bionic Node ile yerel çalıştırın), Alanlar (Spaces), SSH ve WeChat/QQ aynı yerel dizini paylaşır. | [Alanlar](https://x-t-e-r.github.io/kiki/en/features/spaces) · [Telefon](https://x-t-e-r.github.io/kiki/en/features/phone) |
| **Uzun süren işler ve ölçek** | `/goal`, mesaj başına gönderim zamanlamalı kuyruk, cron istemleri, geri alınabilir kapsamlı Bellek, 3 GB+ oturumlarda saniye altı soğuk açılış ve önbellek güvenli bağlam sıkıştırma (250k+ uzun çalıştırmalarda `>=%99` KV-önbellek koruması). | [Uzun süren işler](https://x-t-e-r.github.io/kiki/en/features/long-work) · [Bellek](https://x-t-e-r.github.io/kiki/en/guides/memory) |
| **Personalar, odalar ve eş dizileri** | Yalıtılmış belleğe sahip uzun vadeli Markdown Personalar, 2–6 üyeli moderatörlü Odalar ve oturumlar arası eş dizileri (`ThreadSend`, `ThreadRead`, `@Thread`). | [Roller](https://x-t-e-r.github.io/kiki/en/features/people) |
| **Belgeler, medya ve açık ekosistem** | Yerel PDF/Office çıkarımı (`kiki-extract`), Word/Excel/PPT düzenleme (`kiki-office`), CSV kontrolleri (`kiki-work`), medya/3B (`kiki-media`), `kiki prompt-fields`, geçmiş içeri aktarma, `kiki acp` (Zed/JetBrains) ve `kiki seat` MCP. | [Genişletme](https://x-t-e-r.github.io/kiki/en/features/extend) · [Ekosistem](https://x-t-e-r.github.io/kiki/en/features/ecosystem) |

## Buradan başlayın

### Masaüstü, Android veya CLI indirin

Platformunuzu [GitHub Releases](https://github.com/X-T-E-R/kiki/releases) (`kiki-v<version>`) sayfasından seçin:

| Platform | Masaüstü / Mobil Uygulama | Bağımsız CLI / TUI |
| --- | --- | --- |
| Windows x64 | [`Kiki_*_x64-setup.exe`](https://github.com/X-T-E-R/kiki/releases/latest) (`kiki` komutunu kullanıcı `PATH`'ine ekler; 0.7+ sürümlerinde kendi kendine yeten Git Bash ve `rg` dahildir) | Yükleyiciye dahildir |
| macOS Apple Silicon | [`Kiki_*_aarch64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) | [`kiki-darwin-arm64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-darwin-arm64) |
| macOS Intel | [`Kiki_*_x64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) | [`kiki-darwin-x64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-darwin-x64) |
| Linux x64 | [`Kiki_*_amd64.deb`](https://github.com/X-T-E-R/kiki/releases/latest) (`kiki` komutunu `PATH`'e ekler) veya `.AppImage` | [`kiki-linux-x64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-linux-x64) |
| Linux ARM64 | — | [`kiki-linux-arm64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-linux-arm64) |
| Android 7.0+ | [`Kiki_*_android-release.apk`](https://github.com/X-T-E-R/kiki/releases/latest) (PC'ye bağlanın veya telefonda bağımsız çalıştırın; imzalı uygulama içi güncelleyici) | — |

İlk masaüstü açılışında bir model bağlayın (hesap girişi, kaydetmeden önce doğrulanan API anahtarı veya bu makinedeki mevcut bir oturum) ya da bir dakikalık çevrimdışı turu çalıştırın (kenar çubuğundaki **Discover Kiki** bunu istediğiniz zaman geri getirir).

Linux veya macOS'ta Node.js olmadan bağımsız CLI'ı kurun:

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

Veya npm ile kurun (Node.js 24.22.1+ veya 26.12.1+):

```sh
npm install -g kiki-agent   # CLI/TUI + eşleşen masaüstü derlemesi (yalnızca CLI/TUI için `kiki-agent-lite`)
cd your-project
kiki                        # terminal arayüzü; tarayıcı için `kiki web`, masaüstü uygulaması için `kiki desktop`
```

<details>
<summary>Sağlama toplamları, macOS ilk açılış ve Windows CLI notları</summary>

- Her yükleyici, APK ve bağımsız CLI varlığı yanında bir `.sha256` sağlama toplamı dosyasıyla birlikte gelir (Android sürümleri ayrıca `android-receipt.json` içerir). Kurulum sonrası `kiki --version` ile doğrulayın.
- **macOS:** resmî `0.7+` `.dmg` sürümleri Apple Developer ID sertifikasıyla imzalanmış ve noter onaylıdır (notarized) (`0.6.2` ve imzasız yerel derlemeler için sağlama toplamını doğrulayın, Kiki'yi Uygulamalar'a sürükleyin ve ilk açılışta **Control-tık → Aç** kullanın). `kiki` komutunu `PATH` üzerinde istiyorsanız dahili CLI'ı elle bağlayın.
- **Windows:** 0.7+ Electron masaüstü yükleyicisi ek indirme gerektirmeyen taşınabilir Git Bash, `git` ve `rg` araç zincirini kendi içinde barındırır. Masaüstü paketi olmadan Windows'ta yalnızca CLI'ı npm ile kurarsanız [Git for Windows](https://gitforwindows.org/) kurun (veya `KIKI_SHELL_PATH` değişkenini `bash.exe` yoluna ayarlayın).
- Sağlama toplamı komutları, güncelleme kanalları ve `install.sh --apply` bulut-defter alanı klonlama için [Kurulum](https://x-t-e-r.github.io/kiki/en/getting-started/installation) belgesine bakın.

</details>

<details>
<summary>Ağ ve gizlilik varsayılanları</summary>

- **Varsayılan olarak sıfır telemetri:** açık kaynak derlemeler hiçbir telemetri, çökme raporu veya kullanım analitiği göndermez.
- **Üçüncü taraf kimlik bilgisi toplama yok:** Kiki; `~/.claude`, `~/.codex` veya tarayıcı oturum depoları gibi yerel kimlik bilgisi dosyalarını asla özetlemez, toplamaz veya yüklemez (isteğe bağlı yerel oturum algılaması yalnızca kendi makinenizde kalır).
- **Yalnızca doğrudan sağlayıcı trafiği:** model istekleri yalnızca yapılandırdığınız sağlayıcı uç noktalarına veya yerel sunuculara gider.
- **Uçtan uca şifreli aktarıcı:** isteğe bağlı kendi barındırdığınız `kiki-relay`, hedef alanın P-256 SPKI parmak izine (`fp`) sabitlenmiş iç TLS 1.3 tüneller; böylece aktarıcı düğüm TLS'i sonlandıramaz veya oturum içeriğini okuyamaz.

</details>

### İlk görev

Kimi Code OAuth, bir Kimi Platform anahtarı veya [Sağlayıcılar ve modeller](https://x-t-e-r.github.io/kiki/en/configuration/providers) listesinde yer alan başka bir sağlayıcıyı bağlamak için terminalde `/login` çalıştırın (veya masaüstü uygulamasında **Settings → AI** açın). Ardından somut bir şey isteyin:

```
Take a look at this project and explain its main directories.
```

Aynı çalışma tezgâhı kod dışındaki klasörleri de yönetir. Katalogdan [Kiki Extract](https://x-t-e-r.github.io/kiki/en/customization/plugins#local-document-extraction) (PDF/Office dönüştürme Python ve MarkItDown kullanır) veya [Kiki Office Suite](https://github.com/X-T-E-R/kiki-plugins/tree/main/plugins/official/kiki-office) kurun, ardından şunu isteyin:

```
Read the PDFs in ./sources, check their figures against budget.xlsx, and write summary.md with the file each number came from.
```

Yeni oturumlar **Auto** kipinde başlar: rutin işler kendiliğinden çalışır; hassas dosyalara dokunmadan veya tehlikeli komutlar çalıştırmadan önce size sorulur. `/permission` komutu Her seferinde sor (`manual`), Otomatik (`auto`), Benim yerime onayla (`review`) ve Tam erişim (`yolo`) kipleri arasında geçiş yapar.

## Öne çıkanlar

### Her ajana kendi modelini verin

Ana ajan görevinizi yalıtılmış alt ajanlara böler ve her biri aynı oturumda kendi modeline veya sağlayıcısına bağlanabilir — planlama için güçlü bir akıl yürütme modeli, rutin adımlar için daha ekonomik modeller ve inceleme için farklı bir sağlayıcı. Her profil size ait düz bir Markdown dosyasıdır; herhangi bir alt ajanı açarak kendi dökümünü okuyabilir veya ona doğrudan mesaj gönderebilirsiniz. Bkz. [Tek tezgâh, birçok hat](https://x-t-e-r.github.io/kiki/en/features/workbench) ve [Ajan profilleri](https://x-t-e-r.github.io/kiki/en/features/agent-workflows).

![Tek oturum, birden fazla model: dağıtım ağacındaki her ajan farklı bir modele bağlı (örnek görünüm).](../public/shots/workbench/workbench-per-role-models.en.png)

### İncelenebilir maliyet, eşzamanlılık ve geçmiş

Tamamlanan araç adımları tek bir açılabilir satırda katlanır, sağ şerit alt ajanlara geçtiğinizde sizi takip eder ve `HistorySearch` / `HistoryRead` sıkıştırmalar öncesindeki turları bile arar. **Usage** sayfası token, maliyet ve önbellek isabet oranını gösterir (kullanım döndürmeyen çağrıları sıfır yerine bilinmiyor olarak işaretler), bekleyen her isteği tutan eşzamanlılık kuralını adıyla belirtir ve yalnızca sizin onayınızla içeriksiz harici eşitleme sunar. Bkz. [Günlük kullanım](https://x-t-e-r.github.io/kiki/en/features/daily) ve [Ekran görüntüsü turu](../gallery/gallery.en.md).

![Usage sayfasının Live sekmesi: adlandırılmış bir eşzamanlılık kuralında bekleyen istek ve altta biri etkin biri duraklatılmış kural listesi (örnek görünüm).](../public/shots/daily/ux-usage-live.en.png)

## Belgeler

[Tüm özellikler](https://x-t-e-r.github.io/kiki/en/features/) · [İlk açılış](https://x-t-e-r.github.io/kiki/en/getting-started/first-launch) · [Masaüstü uygulaması](https://x-t-e-r.github.io/kiki/en/getting-started/desktop-app) · [Ajan profilleri](https://x-t-e-r.github.io/kiki/en/customization/agent-profiles) · [Eklentiler](https://x-t-e-r.github.io/kiki/en/customization/plugins) · [Etkileşim ve onaylar](https://x-t-e-r.github.io/kiki/en/guides/interaction) · [Yapılandırma](https://x-t-e-r.github.io/kiki/en/configuration/config-files) · [Komut referansı](https://x-t-e-r.github.io/kiki/en/reference/command) · [Araç referansı](https://x-t-e-r.github.io/kiki/en/reference/tools)

## Kaynak koddan geliştirme

Gereksinimler: Node.js 24.22.1+ veya 26.12.1+, pnpm 10.33.0.

```sh
git clone https://github.com/X-T-E-R/kiki.git && cd kiki && pnpm install
pnpm dev:cli    # CLI'ı geliştirme kipinde çalıştır
pnpm test       # testler  ·  pnpm typecheck  ·  pnpm lint  ·  pnpm build
```

Pull request açmadan önce [CONTRIBUTING.md](../../CONTRIBUTING.md) ve [Davranış Kuralları](../../.github/CODE_OF_CONDUCT.md) dosyalarına bakın. Sorular ve destek kanalları için [SUPPORT.md](../../.github/SUPPORT.md) veya [Discussions](https://github.com/X-T-E-R/kiki/discussions) sayfasına göz atın; hataları [Issues](https://github.com/X-T-E-R/kiki/issues) üzerinden bildirin ve güvenlik açıklarını [SECURITY.md](../../.github/SECURITY.md) doğrultusunda özel olarak iletin.

## Teşekkürler

Kiki, [Kimi Code](https://github.com/MoonshotAI/kimi-code) çatallaması olarak başladı ve artık bağımsız olarak geliştirilmektedir. TUI arayüzü [`pi-tui`](https://github.com/earendil-works/pi-mono/tree/main/packages/tui) üzerine kuruludur ve masaüstü uygulaması [ACKNOWLEDGEMENTS.md](../../ACKNOWLEDGEMENTS.md) dosyasında listelenen çeşitli açık kaynak projelerden kod ve etkileşim kalıpları uyarlar. Erken dönem testleri ve geri bildirimleri için [LINUX DO](https://linux.do/) topluluğundaki geliştiricilere de teşekkür ederiz.

## Lisans

[MIT Lisansı](../../LICENSE) altında yayımlanmıştır.

## Dostlar

[LINUX DO](https://linux.do/)
