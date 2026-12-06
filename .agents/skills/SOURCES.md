# Project skills

Agent skills bundled with this repository. They are plain instruction files: installing them
connects nothing and authorizes nothing.

| Skill | What it is for | Source | Version |
|---|---|---|---|
| `akash` | Deploying on Akash: SDL, Console API, CLI, SDKs, AkashML | [akash-network/akash-skill](https://github.com/akash-network/akash-skill) `skills/akash` | commit `bac29c0c` (release 3.9.1, 2026-11-27) |
| `akash-provider` | Running an Akash provider | same repo, `skills/akash-provider` | same commit |
| `akash-node` | Running an Akash full node or validator | same repo, `skills/akash-node` | same commit |
| `coinbase-for-agents` | Connecting an agent to a Coinbase account (remote MCP or the Coinbase CLI), trading, portfolios, x402 payments | <https://docs.cdp.coinbase.com/coinbase-for-agents/skill.md> | guide version 0.2.3, retrieved 2026-12-06 |

The Akash skills are MIT licensed (see `LICENSE` in each folder). The Coinbase skill is the
guide's body with the YAML header the guide itself prescribes; the documentation site's index
banner and its ` theme={null}` code-fence artifacts were removed, nothing else was changed.

## Where the agents look

```text
.agents/skills/<name>/SKILL.md      the files (read directly by opencode)
.claude/skills/<name>  ->  ../../.agents/skills/<name>      links for Claude Code
```

Both tools pick the skills up when started inside this repository; no extra configuration.

## Updating

```bash
# Akash skills, with the skills CLI (rewrites .agents/skills and the links)
npx skills add akash-network/akash-skill --skill '*' -a claude-code -a opencode -y

# Coinbase guide: fetch it again, keep the header of the existing SKILL.md, replace the body
curl -sL https://docs.cdp.coinbase.com/coinbase-for-agents/skill.md
```

## Note on the Coinbase skill

The arbitrage bot in `tools/` does **not** use this skill: it talks to Coinbase with its own
CDP API key (`tools/coinbase.mjs`). The skill is for letting an agent work with your Coinbase
account interactively. That only becomes possible after you connect it yourself, for example:

```bash
claude mcp add coinbase --transport http https://agents.coinbase.com/mcp   # then /mcp -> Authenticate
```

Until you do, the skill is documentation only.
