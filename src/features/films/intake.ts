/**
 * A film taken in as its bytes arrive, so its first second can play while the
 * rest downloads: the header and index come first, then one chunk a second,
 * each whole in itself (cmv.ts).
 */
import { Film, headLength, readFilm } from './cmv';

export class FilmIntake {
  /** The film, once its header and index are in. Its chunks are readable as
   * `take` hands them out. */
  film: Film | undefined;
  // the film's bytes: what has arrived, then (once `film` is) room for the rest
  private bytes = new Uint8Array(0);
  private got = 0;
  private taken = 0;

  /** Takes the next bytes of the file. */
  push(part: Uint8Array) {
    if (this.got + part.length > this.bytes.length) {
      if (this.film) throw new Error('the film is longer than its index says');
      const grown = new Uint8Array(
        Math.max(2 * this.bytes.length, this.got + part.length)
      );
      grown.set(this.bytes.subarray(0, this.got));
      this.bytes = grown;
    }
    this.bytes.set(part, this.got);
    this.got += part.length;
    if (!this.film) this.open();
  }

  /** Reads the header and index if they are in, and makes room for the whole
   * film. */
  private open() {
    const arrived = this.bytes.subarray(0, this.got);
    const need = headLength(arrived);
    if (need === undefined || this.got < need) return;
    const head = readFilm(arrived);
    const { body, chunks, meta } = head;
    const last = chunks.at(-1);
    const sound = meta.sound ? meta.sound.offset + meta.sound.bytes : 0;
    const length =
      body + Math.max(sound, last ? last.offset + last.draw + last.video : 0);
    if (this.got > length)
      throw new Error('the film is longer than its index says');
    const bytes = new Uint8Array(length);
    bytes.set(arrived);
    this.bytes = bytes;
    this.film = new Film(bytes, head);
  }

  /** The chunks that have arrived whole since the last call, in order. */
  take(): number[] {
    const out: number[] = [];
    const film = this.film;
    if (!film) return out;
    for (; this.taken < film.chunks.length; this.taken++) {
      const chunk = film.chunks[this.taken];
      if (!chunk) break;
      if (this.got < film.body + chunk.offset + chunk.draw + chunk.video) break;
      out.push(this.taken);
    }
    return out;
  }

  /** The whole film, once the file has ended. */
  end(): Film {
    if (!this.film || this.got < this.bytes.length)
      throw new Error('the film ended early');
    return this.film;
  }
}
