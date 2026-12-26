# 보안 정책 · Security Policy

## 취약점 알리기

**공개 이슈에 적지 말고** 저장소의 **Security → [Report a vulnerability](https://github.com/Technoetic/EPCIS-CBV/security/advisories/new)**로 알려 주세요. 알린 사람과 관리자만 볼 수 있습니다. 재현 방법은 합성 데이터로 적어 주세요. 실제 접속 정보, 서명 키, 사내 스키마, 거래 기록은 보내지 마세요.

- **첫 답**: 7일 안에 받았다고 답합니다. 관리자가 한 명이라 더 빠른 답은 약속하지 않습니다.
- **그다음**: 재현되면 고칠 버전과 공개 시점을 함께 정합니다. 재현되지 않거나 범위 밖이면 이유를 알려 드립니다. 고치는 데 걸리는 날짜는 미리 약속하지 않습니다.
- **공개**: 고친 릴리스와 함께 [보안 권고](https://github.com/Technoetic/EPCIS-CBV/security/advisories)를 냅니다. 릴리스 안내에도 어떤 버전이 영향을 받는지 적습니다. 원하면 알려 준 사람의 이름을 적습니다.

조용히 틀린 답도 취약점으로 봅니다. 서명이 없거나 틀린데 통과로 나오거나, 이해하지 못한 입력을 경고 없이 0건으로 답하거나, 가려야 할 식별자가 결과에 남는 경우입니다.

## 고쳐 주는 버전

**가장 최근 마이너 버전만** 고칩니다. 예를 들어 최신이 0.16.x이면 수정은 0.16.x의 다음 패치나 그다음 버전으로 나갑니다. 0.15.x에는 따로 패치를 내지 않으니 최신 버전으로 올려 주세요. 1.0 전에는 마이너 버전에서 출력이나 종료 코드가 바뀔 수 있고, 바뀐 점은 릴리스 안내에 적습니다.

작은 수정은 모아서 냅니다. 정해진 주기는 없습니다. 보안 수정과 틀린 답을 내는 결함은 모으지 않고 냅니다. 받은 파일이 이 저장소에서 만든 것인지 확인하는 방법은 [릴리스하기](docs/releasing.md#verify)에 있습니다.

## Reporting a vulnerability (English)

Please do not open a public issue. Use **Security → [Report a vulnerability](https://github.com/Technoetic/EPCIS-CBV/security/advisories/new)**, which only you and the maintainer can read. Use synthetic data, never live credentials, keys, production schemas or trading records.

You get a first answer within 7 days. There is one maintainer, so no faster answer and no date for a fix is promised. A confirmed problem is fixed in a release and announced in a [security advisory](https://github.com/Technoetic/EPCIS-CBV/security/advisories) and in the release notes, with credit if you want it. A silently wrong answer counts: a missing or bad signature reported as valid, input that was not understood reported as zero, or an identifier left in masked output.

**Only the latest minor version gets fixes.** Older versions get no patches of their own. Small changes are collected into a release and there is no fixed schedule. Security fixes are not held back. [How to check a downloaded file](docs/releasing.md#verify)

## Scope

EPCIS is a local CLI, static analyzer (24 deterministic controls), PostgreSQL 17 kit scaffolder, EPCIS 2.0 event toolkit, and disposable loopback database verifier.

## Built-in Safety Boundaries

1. **Zero external runtime dependencies (Node.js):** The CLI and static analyzer use only Node.js built-in modules (`>=22.16.0`) and never download third-party packages at runtime.
2. **Untrusted workspace boundary:** `lib/workspace.cjs` rejects symlinks and junctions, also when scaffolding with `--force`, refuses paths escaping the selected project root, enforces per-file (4 MiB) and total scan (64 MiB / 10,000 files) budgets, and flags hidden bidirectional/invisible Unicode control characters (`lib/unicode.cjs`).
3. **Loopback-only live verification:** `scripts/verify-postgres.cjs` strictly refuses non-loopback hosts (`127.0.0.1`, `::1`, `localhost`) and refuses passwords embedded inside DSN URLs. A private cluster initialized by the verifier uses a random password and SCRAM authentication.
4. **No hardcoded secrets in kits:** Scaffolded SQL, Python edge workers, and ops configs use explicit placeholders (`REPLACE_WITH_*`) or environment variables (`PGTRACE_DB_DSN` / `PGTRACE_FIXTURE_PASSWORD`). Static control `T15` fails if hardcoded credentials appear in scripts, code, settings or SQL (the forms it looks for are listed in `docs/controls.md`).
5. **Privilege boundaries in SQL kits:** `SECURITY DEFINER` audit/calibration functions pin `SET search_path = pg_catalog, pg_temp` and revoke `EXECUTE` from `PUBLIC` (`T18`). PgBouncer `user_lookup` blocks superusers (`NOT rolsuper`) and expired accounts (`rolvaliduntil`, `T20`).
6. **Checked connection of the edge worker:** `edge_store_and_forward.py` does not start with a database on another host unless the DSN has `sslmode=verify-full` or `verify-ca`. `--allow-plaintext` turns this off and prints a warning at every start.
7. **No program from the current folder:** `trace --db` and `query --db` look for `psql` only in the absolute folders of `PATH`.

## EPCIS & CBV lab

Check externally supplied vocabulary with `cbv validate` before capture. Enable the chosen policy on the server with `--cbv`. Direct SQL calls do not execute that application policy. A normalized document and the party comparison can contain identifying data. Keep the originals, treat approval tables as access-controlled input, and share only reviewed outputs.

- Use synthetic inputs. The event and query commands can return full identifiers, sensor readings and business transactions. The demo HTML uses only bundled examples. The offline engine fetches no external context or event URL. The optional standards verifier downloads only fixed reference files and checks their SHA-256 digests.
- `epcis serve` listens on IPv4 loopback with a fixed plant and requires a random writer token in `PGTRACE_EPCIS_TOKEN`. An optional `PGTRACE_EPCIS_READ_TOKEN` can read every event in that plant. Keep both secrets and `PGPASSWORD` out of command lines and logs. Run the process locally with an isolated lab PostgreSQL role. Do not forward its port, share its tokens with partners or rely on it for TLS, tenant identity, field filtering, durable jobs or delivery guarantees.
- The adapter restricts DSNs to explicit loopback names and ports, strips ambient libpq routing variables and scopes each transaction to the application role and plant. Direct SQL clients can set custom PostgreSQL parameters. Trust only a service that binds the plant to an authenticated caller before applying RLS. Never give a trading partner the service account.
- Keep source bytes and signatures separately. The database stores event JSONB. Hash matching, append-only corrections and event ID checks cannot authenticate a sender. Validate input against the agreed GS1 schema and local partner policy before exchange.
