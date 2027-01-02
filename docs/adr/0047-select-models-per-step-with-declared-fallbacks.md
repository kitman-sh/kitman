# Select models per Step with declared fallbacks

- Status: Accepted
- Date: 2026-08-22
- Amended by: [ADR-0145](0145-choose-among-declared-choices-by-typed-rules-and-record-why.md) (target design: the declared list is the Kit's Agent patched by its Owner's Agent Rules, ordered by typed Facts, and each attempt keeps a Choice Record; shipped dynamic routing lives in [ADR-0114](0114-route-agent-steps-dynamically-across-enabled-harnesses-and-models.md))

Each Step that uses AI declares an ordered list of opaque provider and model references in the portable Loop definition. When a Step attempt starts, Kitman selects the first currently available and policy-authorized reference, records the selected reference and every fallback reason as durable evidence, and never selects outside the declared list. A launch may pin one declared reference but cannot expand the list. References contain no provider credentials or executable code.
