/** A request we understood and won't carry out. The message is shown to the caller. */
export class Refusal extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422 | 503,
    message: string,
  ) {
    super(message);
    this.name = "Refusal";
  }
}
