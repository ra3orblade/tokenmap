# Tokenmap

A 3D city of your Claude Code token usage. Each day is a building, stacked by token type (input, output, cache write, cache read), laid out like a contribution graph. It also renders a static SVG card you can embed in a GitHub profile README.

![Claude Code token usage](widget/tokens.svg)

## How it works

`scripts/scan.mjs` reads the Claude Code transcripts in `~/.claude/projects` and writes per-day totals to `public/usage.json`. Days older than the transcripts are filled in from the `/stats` cache, which only has an estimated total for each day.

Everything runs locally. `usage.json` contains project paths, so it is gitignored. The SVG card only contains aggregate numbers.

## Usage

```sh
npm install
npm run dev      # scan transcripts, then open the 3D view
npm run widget   # scan transcripts, then write widget/tokens.svg
```

In the 3D view you can choose what sets building height (total, a single token type, or activity), color by token mix or model, and switch between sqrt and linear scale.

Options:

- `CLAUDE_PROJECTS_DIR=/path npm run scan` reads transcripts from another directory.
- `node scripts/widget.mjs --out path/to/tokens.svg --weeks 53` sets the card's output path and how many weeks it covers.

## Profile card

Run `npm run widget`, copy `widget/tokens.svg` into your `<username>/<username>` repo, and add it to the README:

```html
<a href="https://github.com/ra3orblade/tokenmap"><img src="tokens.svg" alt="Claude Code token usage" /></a>
```

## License

[MIT](LICENSE)
