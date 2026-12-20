"""Assemble the GitHub Pages site from a published pd-js checkout."""

import argparse
from hashlib import sha256
from pathlib import Path
import shutil


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pd_js", type=Path, help="Directory of the pd-js gh-pages branch")
    parser.add_argument("output", type=Path, help="Empty output directory")
    args = parser.parse_args()

    if not (args.pd_js / "engine" / "pd.mjs").is_file():
        parser.error("Use a published pd-js checkout with a built engine.")
    if args.output.exists() and any(args.output.iterdir()):
        parser.error("Choose an empty output directory.")

    assets = Path(__file__).resolve().parents[1] / "src" / "pd_bottlerocket" / "tutor_ui"
    args.output.mkdir(parents=True, exist_ok=True)
    index = (assets / "index.html").read_text(encoding="utf-8")
    for name in ("tutor.js", "tutor.css"):
        data = (assets / name).read_bytes()
        (args.output / name).write_bytes(data)
        revision = sha256(data).hexdigest()[:12]
        index = index.replace(f'="./{name}"', f'="./{name}?v={revision}"')
    editor_revision = sha256((args.pd_js / "index.html").read_bytes()).hexdigest()[:12]
    index = index.replace('data-src="./editor/"', f'data-src="./editor/?v={editor_revision}"')
    (args.output / "index.html").write_text(index, encoding="utf-8")
    editor = args.output / "editor"
    shutil.copytree(args.pd_js, editor, ignore=shutil.ignore_patterns(".git", ".nojekyll"))
    shutil.copyfile(assets / "tutor-bridge.mjs", editor / "tutor-bridge.mjs")
    with (editor / "app.mjs").open("ab") as app:
        app.write(b"\n" + (assets / "editor-adapter.mjs").read_bytes())
    (args.output / ".nojekyll").touch()


if __name__ == "__main__":
    main()
