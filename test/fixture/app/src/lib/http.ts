import { retryDelay } from "./retry.js";

export class HttpClient {
  async request(url: string): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(url);
      if (res.ok || attempt > 3) return res;
      await new Promise((r) => setTimeout(r, retryDelay(attempt)));
    }
  }
}
