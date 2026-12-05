import { Frame, GIF, Image } from "imagescript";

export type RenderOptions = { width: number; height: number };

const frameDuration = 100;
const finishDuration = 1800;

export const getRaceAnimationDuration = (frames: number) =>
  Math.max(0, frames - 1) * frameDuration + finishDuration;

export const renderFramesToGIF = async (
  images: Buffer[],
  options: RenderOptions,
) => {
  const frames = [];
  for (let index = 0; index < images.length; index++) {
    const image = await Image.decode(images[index]);
    frames.push(Frame.from(
      image,
      index === images.length - 1 ? finishDuration : frameDuration,
    ));
  }

  const gif = new GIF(frames, 0);

  return gif.encode();
};
