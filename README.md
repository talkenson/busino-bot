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
