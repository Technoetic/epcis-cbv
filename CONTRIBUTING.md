# 기여 안내

고치고 싶은 것이 있으면 이슈로 먼저 알려 주세요. 보안 문제는 이슈가 아니라 [보안 정책](SECURITY.md)의 방법으로 알려 주세요.

준비물은 Node.js 22.16 이상과 Git입니다. `npm install`은 필요 없습니다. 실행에 필요한 외부 패키지를 추가하는 변경은 받지 않습니다.

## PR을 올리기 전에

```sh
npm test
npm run parity
node scripts/verify-docs.cjs
python -m unittest discover -s test
```

| 명령 | 확인하는 것 | 걸리는 시간 |
|---|---|---|
| `npm test` | 단위·통합 시험 전체 | 2분 안팎, 느린 Windows PC에서는 5분 |
| `npm run parity` | 버전, 문서의 개수, 매니페스트가 서로 맞는지 | 1초 |
| `node scripts/verify-docs.cjs` | 문서에 적힌 명령의 종료 코드와 저장소 안 링크 | 1분 안팎, 느린 Windows PC에서는 5분 |
| `python -m unittest discover -s test` | 현장 수집기(Python 3.11 이상) | 몇 초 |

고치는 동안에는 관련된 시험 파일 하나만 돌리면 됩니다.

```sh
node test/joins.test.cjs
node --test --test-name-pattern="lot" test/joins.test.cjs
```

저장소의 문서에서 `sh` 블록에 적은 명령과 본문에 적은 `node scripts/...`, `npm ...` 명령은 CI에서도 저장소의 사본에서 실행합니다. PostgreSQL이 필요한 명령이나 다른 셸의 블록처럼 실행하지 않는 것은 이유와 함께 목록에 나옵니다. 지난 릴리스 노트(`docs/releases/`)는 링크만 봅니다. 종료 코드가 0이 아니어야 맞다면 명령 끝이나 바로 윗줄에 `# 종료 코드 2`처럼 적으세요. 읽는 사람의 파일이 필요해서 실행할 수 없는 블록은 바로 앞에 `<!-- verify-docs: skip 이유 -->`를 적습니다. 이유를 빼면 검사가 실패합니다.

규칙 파일을 고쳤다면 [심은 오류 시험](docs/cbv.md#planted-errors)도 돌리세요. 다른 모듈은 `--modules`로 봅니다. 이때는 그 모듈과 가장 가까운 시험만 돌리고, `--all-tests`를 붙이면 나머지 시험도 돌립니다. 한 파일만 고르면 빨리 끝납니다. 놓친 오류가 `missed`에 나오면 시험을 더하거나, 동작이 정말 같은 변경이면 이유를 적어 `scripts/planted-modules.json`의 `equivalent`에 넣습니다.

```sh
node scripts/verify-planted.cjs --file cbv/units.cjs
node scripts/verify-planted.cjs --modules --sample 6 --file kits/full/epcis/joins.cjs
```

## PostgreSQL 검증

서버를 미리 준비할 필요가 없습니다. PostgreSQL 17 실행 파일이 있는 폴더를 주면 임시 클러스터를 만들고, 검사한 뒤 지웁니다. `--pg-bin`에는 자기 PC의 폴더를 적으세요. **운영 서버에는 쓰지 마세요.** 스크립트는 자기 PC 밖의 주소를 거절합니다.

```sh
node scripts/verify-postgres.cjs --pg-bin "/usr/lib/postgresql/17/bin" --profile both --json
```

PostgreSQL이 없으면 PR을 올리세요. GitHub Actions가 PostgreSQL 17에서 모두 돌립니다. 새 확인은 `checks.push('full.NN_이름')`처럼 번호를 붙여 적습니다. CI는 적힌 확인이 모두 실행됐는지 세므로, 하나라도 빠지면 실패합니다.

## 시험을 쓸 때

- **기대값은 밖에서 가져옵니다.** 표준 본문, 공개된 시험 값, 따로 만든 구현의 결과를 씁니다. 우리 코드의 출력을 그대로 붙여 넣으면 틀린 동작까지 굳어집니다. 출처를 주석에 적고, 자료를 싣는다면 [외부 자료 고지](THIRD-PARTY-NOTICES.md)에도 적습니다.
- 규칙마다 걸려야 하는 입력과 통과해야 하는 입력을 함께 시험합니다.
- 임시 폴더는 시험이 끝나면 지웁니다: `t.after(() => fs.rmSync(dir, { recursive: true, force: true }))`
- 합성 데이터만 씁니다. 식별자는 GS1 예제 접두사(`952…`), 주소는 `example.com`, DID는 `did:example:issuer`처럼 씁니다. 회사와 사람의 이름, 메일 주소, 자기 PC의 경로는 넣지 않습니다.
- 어떤 환경에서 돌릴 수 없는 시험은 이유를 적어 건너뜁니다. 네트워크는 쓰지 않습니다.

임시 폴더와 경로, 메일 주소는 `test/repository.test.cjs`가 검사합니다.

## 병합과 릴리스

`main`에는 **all-passed** 검사가 통과한 PR만 병합합니다. Windows, macOS, Ubuntu의 시험, 문서에 적힌 명령의 실행, PostgreSQL 검증이 모두 성공해야 통과합니다. 버전을 올리는 PR은 병합하면 곧 공개되므로 저장소 소유자가 직접 결정합니다. 자세한 순서는 [릴리스하기](docs/releasing.md)에 있습니다.
