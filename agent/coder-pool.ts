export type Coder = { name: string; url: string };

// CODER_URLS lists coder-0, coder-1, … in order; a local factory's URLs are all localhost, so names come from the position.
export function codersOf(urls: string[]): Coder[] {
  return urls.map((url, index) => ({ name: `coder-${index}`, url }));
}

// A coder pod has one working copy, so it works on one delivery at a time; parallel deliveries need several pods.
export class CoderPool {
  private readonly idle: Coder[];
  private readonly waiting: ((coder: Coder) => void)[] = [];

  constructor(coders: Coder[]) {
    this.idle = [...coders];
  }

  async use<T>(work: (coder: Coder) => Promise<T>): Promise<T> {
    const coder = this.idle.shift() ?? await new Promise<Coder>((resolve) => this.waiting.push(resolve));
    try {
      return await work(coder);
    } finally {
      const next = this.waiting.shift();
      if (next) next(coder);
      else this.idle.push(coder);
    }
  }
}
