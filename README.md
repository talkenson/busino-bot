# Bun Bot

Casino-bot implementation in Bun

## Blitz question bank

Import questions from a JSONL file with `bun run blitz:import questions.jsonl`, or pipe JSONL through stdin with `bun run blitz:import -`. Each non-empty line is one question:

```json
{"question":"Сколько ног у двух лошадей?","options":["Шесть","Восемь","Десять"],"correct":2}
```

`correct` is the 1-based option number. Import streams the file, reports invalid line numbers, and skips questions the bot already knows, including questions already played. Valid questions remain queued if other lines are invalid. Re-importing the same file does not create duplicates.

Import fills the queue. The bot takes one question at **10:00, 12:30, and 18:00 Moscow time** and sends it to the known game groups. A slot can run during its first five minutes. Questions stay queued if the slot passes while the bot is offline.

An admin can preview the next question with `/blitz_queue` or start it immediately with `/blitz_run` in the bot's private chat. The prize is fixed at 10 coins per group.

## Production

Create `.env` from `example.env` and set `BOT_TOKEN`, `IS_PRODUCTION=true` for webhook mode, and a dedicated `DENOKV_ACCESS_TOKEN` of at least 12 characters. Start the stack with `docker compose up -d --build`.

The host reverse proxy reaches the bot at `127.0.0.1:3000`. Deno KV is available to the bot over the Compose network. The development stack publishes KV on `127.0.0.1:4512` for local tools. The bot image runs on `linux/amd64` because its current KV client loads a native module.

Check the deployment with `docker compose ps` and `curl -fsS http://127.0.0.1:3000/healthz`. Once the HTTP server is listening, the endpoint returns HTTP 200 after bot initialization and a successful KV read, or HTTP 503 while either check is pending or failing. Docker restarts exited services unless they were stopped manually. Use `docker compose logs --tail=100 bot denokv backup` to investigate an unhealthy service.

The bot records pending horse race announcements in KV when settlement completes. After a restart, it resumes text delivery from the last recorded part. If Telegram accepts a part just before the bot exits, that part can be delivered again. Settlement and coin payouts are unaffected by delivery retries.

### SQLite backups

The backup service takes a verified online SQLite snapshot at startup and then every 24 hours by default. Failed attempts are retried after five minutes. It keeps the latest 14 successful snapshots in `./backups`. Set `BACKUP_INTERVAL_SECONDS` or `BACKUP_KEEP` in `.env` to adjust the schedule or retention. Run `docker compose run --rm backup once` for an additional snapshot. Keep a copy of the snapshots on separate storage to recover from loss of the host disk.

To restore a chosen snapshot, stop writes and preserve the current database files before copying it into place. Run these commands from the project directory with a user that can read the snapshots and write to `data/`.

```sh
snapshot=backups/busino-YYYYMMDDTHHMMSSZ-XXXXXX.sqlite
test "$(sqlite3 -readonly "$snapshot" 'PRAGMA quick_check;')" = ok || exit 1
docker compose stop bot backup denokv || exit 1
previous=$(mktemp -d ./data/.before-restore.XXXXXX) || exit 1
for file in data/denokv.sqlite data/denokv.sqlite-wal data/denokv.sqlite-shm; do
  if [ -e "$file" ]; then mv "$file" "$previous/" || exit 1; fi
done
cp "$snapshot" data/denokv.sqlite || exit 1
docker compose up -d
```
