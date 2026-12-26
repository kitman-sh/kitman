# Can Kitman's GitLab connection make a token for one project?

Yes. An OAuth token with the `api` scope, which is the scope Kitman asks for, made, limited and revoked fine-grained
personal access tokens on gitlab.com. So `access-gitlab` (KIT-1391) goes ahead as planned.

Tested on 2026-12-24 against gitlab.com, version `19.8.0-pre`, with two private projects, A and B. Each token named
project A alone and expired the next day. All three were revoked and both projects deleted afterwards.

## Making, using and revoking

| Call                                                  | GitLab answered |
| ----------------------------------------------------- | --------------- |
| Make a token: `POST /user/personal_access_tokens`     | 201, all three  |
| Revoke it by id: `DELETE /personal_access_tokens/:id` | 204, all three  |
| Use a revoked token over the API                      | 401, all three  |
| Clone with the revoked download token                 | refused         |

The request names the project and the permissions, and the answer to it is the only one that holds the token:

```json
{
  "name": "...",
  "expires_at": "2026-12-25",
  "granular_scopes": [{ "access": "selected_memberships", "permissions": ["download_code"], "project_ids": [1001] }]
}
```

## What each token can do

| Token                                                                     | Works                                                                       | Refused                                                                                              |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `download_code`                                                           | clone A                                                                     | push to A, clone B, read A over the API (403)                                                        |
| `push_code`                                                               | push to A                                                                   | clone A, push to B                                                                                   |
| `read_project`, `download_code`, `read_merge_request`, `create_work_item` | read A (200), list its merge requests (200), create an issue (201), clone A | open a merge request in A, read B, create an issue in B, read its own user, revoke itself (403 each) |

- A refusal over the API is 403 with `insufficient_granular_scope`, and names the permission that is missing. That
  holds for project B too, which a token for A does not see as missing (404).
- A fine-grained token cannot revoke itself without a permission for it: `DELETE /personal_access_tokens/self`
  answered 403, and the token still worked. Kitman revokes by id with the connection, so it keeps the id.
- `push_code` does not include reading. A Step that fetches and pushes needs both tokens, or one with both
  permissions.

## What a token says of itself

By GitLab's documentation and source, not tried here:

- `GET /personal_access_tokens/self` answers a fine-grained token only when it holds the user permission Personal Access
  Token: Read, and otherwise 403. Kitman asks for that permission on each token a person enters, so it can check it.
- The answer names the token's projects and permissions from 19.5. From 19.2, only `GET /personal_access_tokens/:id`
  does, and only to the token's own user or an administrator.

## What GitLab emails

Found on 2026-12-25, with one token made and revoked for each Step: 334 tokens in a day, and an email about each one
made and each one revoked. By GitLab's source, `PersonalAccessTokens::CreateService`, `RevokeService` and
`RotateService` each email the token's user, and GitLab has no setting against it. Tokens that expire share one email a
day for each user, as do those about to. So Kitman makes one token for each Runner, repository and purpose, checks that
it still works before giving it out again, and lets it expire.

Not used instead: project access tokens need Premium or Ultimate on gitlab.com, and each makes a bot user in the
project; deploy tokens cannot push.

## Not tested

- Kitman's own OAuth application. The login was the GitLab CLI's application, which also had `openid`, `profile`,
  `read_user` and `write_repository`. GitLab decides by scope, and `api` is the one Kitman asks for.
- A user of an enterprise group that turned off personal access tokens. By GitLab's source it answers 422 with "Not
  permitted to create". `access-gitlab-entered` serves those connections, and GitLab older than 19.2.
- Self-managed GitLab.

The API calls are recorded in `apps/api/src/forge-gateway/recorded/gitlab-tokens.json`, with names, ids and tokens
replaced. Clones and pushes were run with `git` and are not recorded.
