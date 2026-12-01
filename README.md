# 🎧 AudioRead — Self-Hosted AI Audiobook Reader

Turn any **EPUB, PDF, DOCX, or TXT** ebook (or your entire **Calibre** library) into an **Audible-style remote audiobook player** with synchronized **Kindle-style Dark Mode Book Pages**, **Custom Family Profiles**, and **300+ free forever neural voices** — running right on your **Windows PC, Mac, or Raspberry Pi**.

## ✨ Features
- **100% Free Forever Neural Voices (Default):** Powered by Microsoft Edge Neural TTS (**318 natural voices**, 47 English US/UK/AU/CA narrators) — **$0, no account, and no API key required**.
- **Optional Google Gemini 3.8 TTS:** Switch to `gemini-3.8-flash-tts` or `gemini-3.8-flash-lite-tts` anytime in Settings if you want to use a Google AI Studio API key with custom narration style prompts.
- **Smart Disk Audio Cache & Look-Ahead Prefetch:** Every passage is cached locally in `data/audio-cache/` so re-listening is instant. Includes one-click **Pre-generate Chapter** and automatic background prefetching while playing.
- **Kindle-Style Book Page Read-Along:** Preserves exact EPUB chapters (from the book's real Table of Contents), headings, italics, bold, and quotes inside paginated dark-mode book pages that **auto-turn as you listen**. Tap any paragraph to jump playback right there, or toggle between **Pages** and **Scroll**.
- **Mobile-First Audible UI:** Dedicated **🎧 Player** and **📖 Read** tabs on phones, floating bottom playback dock, swipe-to-turn pages, lock-screen & Bluetooth controls (Media Session API), `-15s`/`+30s` skip, `0.75x–2.0x` speed, sleep timer, and bookmarks.
- **Custom Profiles:** Create separate profiles (e.g., *Main*, *Kids*, *Study*), load specific books into each profile, and keep listening progress and bookmarks completely separate per person.
- **Calibre Library Sync + Browser Upload:** Upload `.epub`, `.pdf`, or `.txt` files straight from your phone or computer, or sync an entire Calibre library folder in one click.

---

## 💻 Setup on Windows

### 1. Install Node.js (One-Time)
Download and install **Node.js (LTS)** from [https://nodejs.org](https://nodejs.org/) (keep all default options checked).

### 2. Download This App
- **Option A (Git):**
  ```powershell
  git clone https://github.com/bambam1995/audiobook-reader.git
  cd audiobook-reader
  ```
- **Option B (No Git needed):** Click the green **Code → Download ZIP** button on GitHub and extract the folder anywhere (e.g. `Documents\audiobook-reader`).

### 3. Launch
Double-click **`start.bat`**.
- On first launch, it automatically installs dependencies (`npm install`), starts the server on port `9090`, and opens **http://localhost:9090** in your browser.
- *(Or run manually in PowerShell/Terminal: `npm install && npm start`)*

---

## 🍎 Setup on macOS

### 1. Install Node.js (One-Time)
Install **Node.js (LTS)** from [https://nodejs.org](https://nodejs.org/) — or via Homebrew:
```bash
brew install node
```

### 2. Download This App
- **Option A (Terminal / Git):**
  ```bash
  git clone https://github.com/bambam1995/audiobook-reader.git
  cd audiobook-reader
  ```
- **Option B (ZIP):** Click **Code → Download ZIP** on GitHub and unzip it into your `Applications` or `Documents` folder.

### 3. Launch
- **From Terminal:**
  ```bash
  npm install
  npm start
  ```
  Then open **http://localhost:9090** in Safari or Chrome.
- **Or double-click `start.command` in Finder:**
  *(First time on macOS, right-click `start.command` → **Open**, or run `chmod +x start.command` in Terminal once so macOS allows running it.)*

---

## 📱 Listening from Your Phone (iOS & Android)

1. Make sure AudioRead is running on your Windows PC or Mac.
2. In the app, tap **⚙ Settings** and scroll to **Remote Access URLs** (or check the terminal startup banner) to see your **Home Wi-Fi** URL (e.g., `http://192.168.1.42:9090`).
3. Open that URL in Chrome or Safari on your phone (on the same Wi-Fi network) and tap **Add to Home Screen** for a full-screen app experience with lock-screen & Bluetooth play/pause controls.
4. *(Optional — Listen Away From Home):* Install free [Tailscale](https://tailscale.com/) on your computer and phone, then use the **Tailscale Remote** URL shown in Settings from anywhere in the world!

---

## 📚 Adding Your Books & Setting Up Profiles

1. **Upload Books:** Click **＋ Upload** in the top bar (works from both PC/Mac and your phone) to upload `.epub`, `.pdf`, `.docx`, or `.txt` files.
2. **Sync a Calibre Library:** Open **⚙ Settings → Calibre Library Folder**, enter your Calibre library path (e.g., `~/Calibre Library` on Mac or `C:\Users\<You>\Calibre Library` on Windows), and click **↻ Sync Now**.
3. **Create Custom Profiles:** Click the profile pill (**🎧 Main Library ▾**) in the top bar to create profiles, switch between them, or tap the **👤** icon on any book cover to choose which profiles it appears in.
4. **Change Voices:** Click **⚙ Settings** to audition and pick from 20 curated audiobook narrators, load all **318 free Microsoft Edge Neural voices**, or switch to **Google Gemini 3.8 TTS** with your own API key.

---

## ⚙️ Optional Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `9090` | Server port |
| `CALIBRE_DIR` | Auto-detected | Default Calibre library directory |
| `GEMINI_API_KEY` | *(optional)* | Pre-configure Google Gemini TTS API key via environment |
