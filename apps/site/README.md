# kitman.sh

What people see before they sign in: the front page, the film, the docs, the changelog, the price and the rest. The build makes it into files, so it has no session, no database and no call to the API.

<a href="https://kitman.sh"><img alt="The front page. Throw it a task. It fetches a pull request. Kitman, a golden mountain dog, watches a ball fly past its kennel, which says localhost." src="design/front-page.png"></a>

```bash
bun --filter @kitman/site dev     # http://localhost:3020
```

| To change                        | Edit                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| A part of the front page         | `app/components/landing`, one file each                                                           |
| Another page                     | `app/pages`                                                                                       |
| A guide                          | [`apps/web/content/docs`](../web/content/docs), and its line in `docs-groups.ts`                  |
| The Kits page                    | `content/kits.json`                                                                               |
| The changelog                    | The release on GitHub. `scripts/refresh-releases.ts` keeps a copy for a build that can't reach it |
| The colours, the type or the dog | [`packages/brand`](../../packages/brand)                                                          |

The [development guide](../../docs/agents/development.md#the-public-site) has the rules, [ADR-0136](../../docs/adr/0136-give-the-public-site-an-app-of-its-own.md) says why it is an app of its own, and [One domain](../../docs/operations/one-domain.md) puts it at the root with the app below `/app`.
