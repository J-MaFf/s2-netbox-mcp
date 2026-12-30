import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/** The controller's default Photo ID Size Limit setting. */
export const DEFAULT_MAX_PHOTO_KB = 80;
/** Largest PICTURE the NBAPI v2 guide allows (printed p. 237). */
export const MAX_PHOTO_KB = 650;
/** Largest picture GetPicture will return (printed p. 14). */
export const MAX_READABLE_PHOTO_KB = 120;

/** A photo problem the caller can fix; its message is shown as is. */
export class PhotoFileError extends Error {}

/** Reads a local JPEG, checking type and size before loading it. */
export async function readJpeg(path: string, maxKb: number): Promise<Buffer> {
  if (!isAbsolute(path)) throw new PhotoFileError('FILEPATH must be an absolute path to a JPEG file.');
  let file;
  try {
    file = await open(path, 'r');
  } catch (err) {
    throw new PhotoFileError(`Could not open the photo file: ${(err as NodeJS.ErrnoException).code ?? 'unknown error'}.`);
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new PhotoFileError('FILEPATH is not a regular file.');
    if (info.size > maxKb * 1024) {
      throw new PhotoFileError(
        `The photo is ${Math.ceil(info.size / 1024)} KB, over the ${maxKb} KB limit. Resize it, or raise MAXKB ` +
          `(up to ${MAX_PHOTO_KB}) if the controller's Photo ID Size Limit allows it.`
      );
    }
    const data = await file.readFile();
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) {
      throw new PhotoFileError('The photo file is not a JPEG.');
    }
    return data;
  } finally {
    await file.close();
  }
}

/**
 * A stored file name unique to the person. The controller's own default is
 * "lastname firstname.jpg", which two people with the same name would share,
 * so one person's upload could replace the other's photo. Characters outside
 * [A-Za-z0-9_] are hex-escaped to keep the name both safe and unique.
 */
export function photoFileName(personId: string): string {
  return `${personId.replace(/[^A-Za-z0-9_]/g, (char) => `-${char.codePointAt(0)!.toString(16)}-`)}.jpg`;
}
