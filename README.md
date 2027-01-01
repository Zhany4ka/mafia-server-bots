# Mafia Server & Bots

Host a game of Mafia on one computer. Start with ten bots, follow the conversation and votes, and use the local control panel to see what happened at night. The server supports 16 roles and three languages. It can play a complete game without an API key.

[How the game engine works](ENGINE.md) · [Run without the panel](#run-without-the-panel) · [Test the server](#test-the-server)

## Play a first match

Install **Node.js 20 or later** with npm and Git. These commands use Node.js 24 in the tested setup.

```sh
git clone https://github.com/Zhany4ka/mafia-server-bots.git
cd mafia-server-bots
npm ci
```

Choose the command for your shell. Offline mode keeps this first match local even if your computer already has provider keys.

**PowerShell**

```powershell
$env:AI_OFFLINE = "1"
npm start
```

**Bash**

```bash
AI_OFFLINE=1 npm start
```

1. Open [the control panel](http://127.0.0.1:8787) on the same computer.
2. Select **EN**, **KK** or **RU**. English is the default.
3. Click **Seat Bots**. This starts the server and fills the table. Wait for all ten bots to be ready, then click **Start Match**.
4. Watch **Game Table**. The **Night actions** switch reveals private actions to the operator. Use it to see why a particular player survived.
5. Choose **New Match** to reset the room, or **Stop Server** to end the session. Press `Ctrl+C` in the terminal to close the panel.

Use **Match & Models** to change the deck, timers, human seats or model assignments. Save changes before seating bots. The panel supports 10–20 seats. With the default of zero human seats, the bots can play on their own. Reserving human seats means the server waits for people to join through a compatible connection. The panel is an operator view.

## Languages

| Code | Language | Use in the panel |
| --- | --- | --- |
| `en` | English | EN |
| `kk` | Kazakh | KK |
| `ru` | Russian | RU |

The interface switches immediately. If the bots have already been seated, start a new match to apply the language to gameplay. Role names, server announcements, bot dialogue and instructions to models use the game language. Diagnostic logs use English and may quote the original chat.

## Optional model providers

The game reads **`OPENROUTER_API_KEY`** and **`DEEPSEEK_API_KEY`** from the process environment only. It does not load a credentials file. Set the variable for each provider you want to use, then start or restart the panel from that shell. Omit the second key if you only use one provider.

**PowerShell 7** can prompt for each key without displaying it.

```powershell
$env:AI_OFFLINE = "0"
$env:OPENROUTER_API_KEY = Read-Host "OpenRouter key" -MaskInput
$env:DEEPSEEK_API_KEY = Read-Host "DeepSeek key" -MaskInput
npm start
```

**Bash**

```bash
export AI_OFFLINE=0
read -rsp "OpenRouter key " OPENROUTER_API_KEY && echo
read -rsp "DeepSeek key " DEEPSEEK_API_KEY && echo
export OPENROUTER_API_KEY DEEPSEEK_API_KEY
npm start
```

- Assign a provider and model to each bot under **Match & Models**. OpenRouter uses `vendor/model` identifiers. Direct DeepSeek identifiers start with `deepseek:`. Availability depends on your account.
- A bot uses local rules if its provider is unavailable or a reply cannot be used. Local bots use game history and role-specific decisions with a limited set of phrases.
- **Provider tests and model games can incur charges.** Model requests include game messages and the private information available to the acting bot. Set `AI_OFFLINE=1` to disable both providers.

## Run without the panel

Run these commands in **two terminals** in the repository directory. The server stays online after the match and the bot process exits. For an entirely local run, set `AI_OFFLINE=1` in **both** terminals. For model games, both processes need the appropriate environment variables.

| Terminal | Command | What to expect |
| --- | --- | --- |
| 1 | `npm run server` | The game server listens on `127.0.0.1:3000`. |
| 2 | `npm run bots` | Ten bots join, confirm readiness and begin Day 1 automatically. |

Check [local match status](http://127.0.0.1:3000/status) for the phase, players, day and winner. To play again, restart the server and run `npm run bots` again. Alternatively, send a local `POST` to `/admin/newmatch` with an empty JSON object before relaunching the bots.

### Configuration

Set environment variables before starting a process. When using the panel, use its settings for the table size, human seats, deck and timers. Saved panel settings in `panel-settings.json` override first-launch preferences.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AI_OFFLINE` | `0` | Set to `1` to ignore provider keys and use local decisions. |
| `GAME_LANG` | `en` | First-launch preference or standalone game language. |
| `PANEL_PORT` | `8787` | Local control panel port. |
| `BOT_PORT` | `3000` | Game port. Use the same value for the server and bots. |
| `BOT_HOST` | `127.0.0.1` | Use `0.0.0.0` only on a trusted LAN. Keep bots on the server computer. |
| `MAX_PLAYERS` | `10` | Standalone room size, 5–20. |
| `REAL_PLAYERS` | `0` | Standalone seats reserved for humans. |
| `BOT_COUNT` | Room size minus human seats | Number of bots the standalone runner connects, 1–20. |
| `ROLE_POOL` | `1,1,2,2,2,2,3,4,6,7` | Standalone deck. See the [role list](ENGINE.md#roles). |
| `BOT_MODELS` | Built-in lineup | Comma-separated model IDs in bot name order, starting with Alpha. |
| `PROMPT_CACHE` | `1` | Set to `0` to disable explicit prompt caching. |
| `MANUAL_BOT_START` | Panel `1`, standalone `0` | Hold a bots-only room until the operator starts it. |
| `BENCHMARK_DISABLE` | `0` | Set to `1` to disable match reports and model traces. |

The default setup is for local use. The status page and operator panel expose hidden roles and private actions. Keep these views private and avoid exposing the game port to the public internet.

## Test the server

```sh
npm test
npm run smoke
```

`npm test` checks message encoding, multiplayer, voting, spectators, provider selection, localization and reports. `npm run smoke` runs three accelerated ten-bot matches in parallel, one per language. It checks the opening speeches, dealt roles, votes, final report and delivery of the result to every bot. Both commands work without provider access. To run one match, use `npm run smoke -- kk`, for example.

### Local output

- `logs/` contains game logs.
- `benchmarks/<match-id>/match_report.json` contains the roster, timeline and result. A completed bot match without model calls is marked `LOCAL` and excluded from model rankings.
- `benchmarks/<match-id>/llm_trace.jsonl` records model requests and replies when used. Cost figures are estimates.

These files can contain private game information. Git ignores them, installed dependencies and saved panel settings.
