import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { BlitzQueueQuestion } from "./blitzQueue.ts";
import { enqueueBlitzQuestions, validateBlitzQueueQuestion } from "./blitzQueue.ts";

const batchSize = 100;

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const inputPath = Bun.argv[2];
if (!inputPath || Bun.argv.length > 3) {
  fail("Использование: bun run blitz:import <file.jsonl|->");
}

const input = inputPath === "-" ? process.stdin : createReadStream(inputPath);
const lines = createInterface({ input, crlfDelay: Infinity });

let lineNumber = 0;
let invalid = 0;
let queued = 0;
let duplicates = 0;
let batch: BlitzQueueQuestion[] = [];

const flush = async () => {
  if (batch.length === 0) return;
  const result = await enqueueBlitzQuestions(batch);
  queued += result.added;
  duplicates += result.duplicates;
  batch = [];
};

try {
  for await (const sourceLine of lines) {
    lineNumber++;
    const line = lineNumber === 1 ? sourceLine.replace(/^\uFEFF/, "").trim() : sourceLine.trim();
    if (!line) continue;

    let question: BlitzQueueQuestion | undefined;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("ожидается JSON-объект");
      }

      const record = parsed as Record<string, unknown>;
      if (!Number.isSafeInteger(record.correct) || Number(record.correct) < 1) {
        throw new Error("поле correct должно содержать номер правильного варианта, начиная с 1");
      }
      if (!Array.isArray(record.options)) {
        throw new Error("поле options должно быть массивом строк");
      }

      question = validateBlitzQueueQuestion({
        question: record.question,
        options: record.options,
        correctIndex: Number(record.correct) - 1,
      });
    } catch (error) {
      invalid++;
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`Строка ${lineNumber}: ${detail}`);
    }

    if (question) {
      batch.push(question);
      if (batch.length >= batchSize) await flush();
    }
  }

  await flush();
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  fail(`Импорт вопросов прерван: ${detail}`);
}

console.log(`Добавлено: ${queued}; уже было в очереди: ${duplicates}; ошибок: ${invalid}.`);
if (invalid > 0) process.exitCode = 1;
