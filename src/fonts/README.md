# Fallback font

Zetacord Sans is a renamed subset of [DejaVu Sans 2.37](https://dejavu-fonts.github.io/). It loads only when the canvas library finds no system fonts. The regular face covers Latin, Greek, Cyrillic, punctuation and game symbols. Install system fonts for other writing systems. See [LICENSE](LICENSE) for redistribution terms.

The source file is `ttf/DejaVuSans.ttf` from `dejavu-fonts-ttf@2.37.3`. FontTools 4.69.1 generated the subset with these options.

```sh
pyftsubset DejaVuSans.ttf --output-file=DejaVuSans-subset.ttf \
  --unicodes="U+0020-024F,U+0300-052F,U+2000-206F,U+20A0-20CF,U+2190-21FF,U+2200-22FF,U+2500-27BF,U+FFFD" \
  --no-hinting --layout-features='kern,liga,mark,mkmk' --name-IDs='0,1,2,3,4,5,6,13,14'
```

The final TrueType name table uses `Zetacord Sans` for IDs 1, 3 and 4 and `ZetacordSans` for ID 6.
