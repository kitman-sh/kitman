# Effect-Native Package Boundaries

Accepted. Kitman internal packages expose Effect-native APIs by default so application code composes typed failures and async work without Promise wrappers. The public SDK is the exception: `@kitman-sh/sdk/effect` is the source Effect-native entrypoint, while `@kitman-sh/sdk` remains a regular Promise-based TypeScript entrypoint that only wraps the Effect client for non-Effect consumers.
