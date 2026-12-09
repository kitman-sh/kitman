import * as Schema from 'effect/Schema'

export class RepositoryConfigInvalid extends Schema.TaggedError<RepositoryConfigInvalid>()('RepositoryConfigInvalid', {
  file: Schema.String,
  reason: Schema.String
}) {
  override get message() {
    return `${this.file} does not evaluate to a Repository Profile: ${this.reason}`
  }
}
