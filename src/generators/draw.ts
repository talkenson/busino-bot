import { createCanvas, registerFont, type CanvasRenderingContext2D } from "canvas";
import { createSpeeds, getFinishTime } from "./horse_sequence.ts";
import { renderFramesToGIF } from "./renderFramesToGIF.ts";
import fontPath from "./inconsolata.ttf" assert { type: "file" };

registerFont(fontPath, { family: "Inconsolata" });

const WIDTH = 720;
const HEADER = 104;
const LANE_HEIGHT = 62;
const FOOTER = 76;
const START_X = 144;
const FINISH_X = 580;
const FRAME_COUNT = 96;
const COLORS = ["#f0a36a", "#eacd75", "#8ec9c2", "#c2a8de"];
const COATS = ["#bd7045", "#785442", "#ddd4b5", "#373d47"];

type Runner = { id: number; distance: number; finish: number };

const roundedBox = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  fill: string,
) => {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fillStyle = fill;
  ctx.fill();
};

const fitText = (ctx: CanvasRenderingContext2D, text: string, width: number) => {
  if (ctx.measureText(text).width <= width) return text;
  const characters = Array.from(text);
  while (characters.length > 0 && ctx.measureText(`${characters.join("")}…`).width > width) {
    characters.pop();
  }
  return `${characters.join("")}…`;
};

const drawTrack = (ctx: CanvasRenderingContext2D, count: number, horseNames?: string[]) => {
  const bottom = HEADER + count * LANE_HEIGHT;
  ctx.fillStyle = "#102d2c";
  ctx.fillRect(0, 0, WIDTH, bottom + FOOTER);

  ctx.fillStyle = "#f6edd8";
  ctx.font = "bold 25px Inconsolata";
  ctx.fillText("БУЗИНО", 28, 38);
  ctx.font = "16px Inconsolata";
  ctx.fillStyle = "#9eb7a8";
  ctx.fillText("СКАЧКИ", 29, 61);

  // Distant terraces and a low fence give the straight a stadium setting.
  ctx.fillStyle = "#1c4037";
  for (let x = 25; x < WIDTH - 20; x += 38) {
    ctx.fillRect(x, 78, 28, 15 + (x % 3) * 2);
  }
  ctx.strokeStyle = "#c8d0b2";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(24, HEADER - 7);
  ctx.lineTo(WIDTH - 24, HEADER - 7);
  ctx.stroke();
  for (let x = 30; x < WIDTH - 20; x += 28) {
    ctx.fillStyle = "#c8d0b2";
    ctx.fillRect(x, HEADER - 12, 2, 12);
  }

  for (let lane = 0; lane < count; lane++) {
    const y = HEADER + lane * LANE_HEIGHT;
    ctx.fillStyle = lane % 2 === 0 ? "#3d6650" : "#365c49";
    ctx.fillRect(24, y, WIDTH - 48, LANE_HEIGHT);
    ctx.fillStyle = "#ffffff0b";
    for (let stripe = START_X; stripe < FINISH_X; stripe += 40) {
      ctx.fillRect(stripe, y, 20, LANE_HEIGHT);
    }
    ctx.strokeStyle = "#acc59855";
    ctx.lineWidth = 1;
    ctx.setLineDash([6, 8]);
    ctx.beginPath();
    ctx.moveTo(24, y + LANE_HEIGHT);
    ctx.lineTo(WIDTH - 24, y + LANE_HEIGHT);
    ctx.stroke();
    ctx.setLineDash([]);

    const color = COLORS[lane % COLORS.length];
    roundedBox(ctx, 34, y + 15, 30, 30, 8, color);
    ctx.fillStyle = "#132a28";
    ctx.textAlign = "center";
    ctx.font = "bold 22px Inconsolata";
    ctx.fillText(String(lane + 1), 49, y + 38);
    if (horseNames?.[lane]) {
      ctx.textAlign = "left";
      ctx.font = "bold 15px Inconsolata";
      ctx.fillStyle = "#f6edd8";
      ctx.fillText(fitText(ctx, horseNames[lane], FINISH_X - 100), 80, y + 18);
    }
  }

  // The runner's nose crosses this exact x-coordinate at 100%.
  for (let y = HEADER; y < bottom; y += 8) {
    for (let column = 0; column < 2; column++) {
      ctx.fillStyle = (Math.floor((y - HEADER) / 8) + column) % 2 === 0
        ? "#f7efdc"
        : "#1b3932";
      ctx.fillRect(FINISH_X + column * 8, y, 8, Math.min(8, bottom - y));
    }
  }
  ctx.textAlign = "center";
  ctx.font = "bold 12px Inconsolata";
  ctx.fillStyle = "#f6edd8";
  ctx.fillText("ФИНИШ", FINISH_X + 8, HEADER - 19);
  ctx.textAlign = "left";
};

const drawHorse = (
  ctx: CanvasRenderingContext2D,
  noseX: number,
  groundY: number,
  id: number,
  phase: number,
  running: boolean,
) => {
  const color = COLORS[id % COLORS.length];
  const coat = COATS[id % COATS.length];
  const stride = running ? Math.sin(phase) : 0;
  const lift = running ? Math.abs(Math.sin(phase)) * 2 : 0;
  ctx.save();
  ctx.translate(noseX - 30, groundY - lift);

  ctx.fillStyle = "#102a2848";
  ctx.beginPath();
  ctx.ellipse(-5, 5 + lift, 31, 5, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.lineCap = "round";
  for (const [hip, direction, behind] of [
    [-18, 1, true], [8, -1, true], [-15, -1, false], [11, 1, false],
  ] as const) {
    const reach = direction * stride * 13;
    ctx.strokeStyle = behind ? "#27392f" : coat;
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(hip, -16);
    ctx.lineTo(hip + reach * 0.6, -6);
    ctx.lineTo(hip + reach, 2);
    ctx.stroke();
    ctx.strokeStyle = "#172b27";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(hip + reach, 2);
    ctx.lineTo(hip + reach + 4, 2);
    ctx.stroke();
  }

  ctx.strokeStyle = "#202f2b";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(-26, -24);
  ctx.bezierCurveTo(-36, -22, -32, -8, -41, -11 + stride * 3);
  ctx.stroke();

  ctx.fillStyle = coat;
  ctx.beginPath();
  ctx.ellipse(-7, -23, 24, 11, -0.06, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(7, -25);
  ctx.bezierCurveTo(13, -31, 11, -43, 19, -43);
  ctx.lineTo(26, -37);
  ctx.lineTo(30, -32);
  ctx.quadraticCurveTo(29, -26, 22, -29);
  ctx.lineTo(16, -24);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = "#23382f";
  ctx.beginPath();
  ctx.moveTo(18, -40);
  ctx.lineTo(17, -48);
  ctx.lineTo(22, -43);
  ctx.fill();
  ctx.strokeStyle = "#263b30";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(17, -42);
  ctx.lineTo(11, -30);
  ctx.stroke();
  ctx.fillStyle = "#152b26";
  ctx.beginPath();
  ctx.arc(24, -36, 1.4, 0, Math.PI * 2);
  ctx.fill();

  roundedBox(ctx, -13, -30, 20, 15, 3, color);
  ctx.fillStyle = "#15332b";
  ctx.textAlign = "center";
  ctx.font = "bold 11px Inconsolata";
  ctx.fillText(String(id + 1), -3, -19);

  // Jockey leans into the run, with a matching cap and saddle cloth.
  ctx.strokeStyle = "#172e29";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(-5, -31);
  ctx.lineTo(2, -40);
  ctx.lineTo(11, -36);
  ctx.stroke();
  ctx.strokeStyle = "#f5ecd7";
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(-5, -30);
  ctx.lineTo(-9, -38);
  ctx.lineTo(0, -43);
  ctx.stroke();
  ctx.fillStyle = "#f2c99e";
  ctx.beginPath();
  ctx.arc(5, -46, 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(4, -48, 5, Math.PI, Math.PI * 2);
  ctx.lineTo(12, -48);
  ctx.closePath();
  ctx.fill();

  ctx.restore();
};

export const drawHorses = (series: number[][], horseNames?: string[]) => {
  const height = HEADER + series.length * LANE_HEIGHT + FOOTER;
  const canvas = createCanvas(WIDTH, height);
  const ctx = canvas.getContext("2d");
  const background = createCanvas(WIDTH, height);
  drawTrack(background.getContext("2d"), series.length, horseNames);
  const finishTimes = series.map(getFinishTime);
  const order = finishTimes
    .map((finish, id) => ({ finish, id }))
    .toSorted((first, second) => first.finish - second.finish);
  const lastFinish = Math.max(...finishTimes);
  const distances = series.map((speeds) => {
    let position = 0;
    return [0, ...speeds.map((speed) => (position += speed))];
  });
  const buffers: Buffer[] = [];

  for (let frame = 0; frame < FRAME_COUNT; frame++) {
    const time = frame / (FRAME_COUNT - 1) * (lastFinish + 3);
    const runners: Runner[] = distances.map((positions, id) => {
      const step = Math.min(Math.floor(time), positions.length - 1);
      const next = positions[Math.min(step + 1, positions.length - 1)];
      const position = positions[step] + (next - positions[step]) * (time % 1);
      return { id, distance: Math.min(100, position), finish: finishTimes[id] };
    });
    const finished = time >= order[0].finish;
    const leader = runners.toSorted((first, second) => second.distance - first.distance)[0];
    ctx.drawImage(background, 0, 0);

    roundedBox(ctx, WIDTH - 160, 23, 132, 35, 18, finished ? "#eacd75" : "#274b40");
    ctx.textAlign = "center";
    ctx.font = "bold 16px Inconsolata";
    ctx.fillStyle = finished ? "#15332b" : "#d8e6d7";
    ctx.fillText(finished ? "ФИНИШ" : "ЗАБЕГ", WIDTH - 94, 46);

    for (const runner of runners) {
      const y = HEADER + runner.id * LANE_HEIGHT;
      const crossed = time >= runner.finish;
      const x = START_X + runner.distance / 100 * (FINISH_X - START_X);
      drawHorse(ctx, x, y + 53, runner.id, time * 0.6 + runner.id, !crossed);
      ctx.fillStyle = crossed ? "#f3ecd9" : "#bed1b7";
      ctx.textAlign = "right";
      ctx.font = crossed ? "bold 24px Inconsolata" : "18px Inconsolata";
      const rank = order.findIndex(({ id }) => id === runner.id) + 1;
      ctx.fillText(crossed ? `${rank}` : `${Math.floor(runner.distance)}%`, WIDTH - 37, y + 39);
    }

    const footerY = HEADER + series.length * LANE_HEIGHT;
    ctx.textAlign = "left";
    ctx.fillStyle = "#9eb7a8";
    ctx.font = "13px Inconsolata";
    ctx.fillText(finished ? "ПОБЕДИТЕЛЬ" : "ЛИДИРУЕТ", 29, footerY + 27);
    ctx.font = "bold 25px Inconsolata";
    ctx.fillStyle = COLORS[(finished ? order[0].id : leader.id) % COLORS.length];
    const leadingId = finished ? order[0].id : leader.id;
    const leadingLabel = horseNames?.[leadingId]
      ? `№${leadingId + 1} ${horseNames[leadingId]}`
      : `ЛОШАДЬ №${leadingId + 1}`;
    ctx.fillText(fitText(ctx, leadingLabel, 392), 28, footerY + 55);

    if (finished) {
      ctx.textAlign = "center";
      for (let rank = 0; rank < order.length; rank++) {
        const x = WIDTH - 28 - (order.length - rank) * 62;
        roundedBox(ctx, x, footerY + 16, 54, 46, 7, "#294b40");
        ctx.fillStyle = "#b0c5b6";
        ctx.font = "10px sans-serif";
        ctx.fillText(`${rank + 1} место`, x + 27, footerY + 31);
        ctx.fillStyle = COLORS[order[rank].id % COLORS.length];
        ctx.font = "bold 18px Inconsolata";
        ctx.fillText(`№${order[rank].id + 1}`, x + 27, footerY + 53);
      }
    } else {
      ctx.fillStyle = "#294b40";
      ctx.fillRect(WIDTH - 206, footerY + 33, 178, 6);
      ctx.fillStyle = "#99b69a";
      ctx.fillRect(WIDTH - 206, footerY + 33, 178 * leader.distance / 100, 6);
    }
    buffers.push(canvas.toBuffer("image/png"));
  }

  return { buffers, width: WIDTH, height };
};

if (import.meta.main) {
  const result = drawHorses(createSpeeds(4, 0));
  await Bun.write("last.png", new Uint8Array(result.buffers.at(-1)!));
  await Bun.write("file.gif", await renderFramesToGIF(result.buffers, result));
}
