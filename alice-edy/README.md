# Alice Edy portfolio

Open `index.html` in a browser. For an HTTP preview, run this from the repository root.

```sh
python3 -m http.server 8000 --directory alice-edy
```

Then open [localhost:8000](http://localhost:8000/). The site uses plain HTML, CSS, and JavaScript. Its artwork, fonts, and interaction code are all local.

- Edit the content and artwork references in `index.html`. The full artwork files are in `images/`.
- The preview uses the photographs from [Alice's existing portfolio](https://www.aliceedyart.com/gallery). The gallery uses descriptive image text because the source page does not list titles, years, media, or sizes.
- Studio enquiries use Alice's public email address. Newsletter signup requires connecting the production mailing-list service.
- Remove the preview's `noindex` tag when publishing the approved site. If replacing the original domain, redirect `/gallery`, `/about`, `/curriculumvitae`, and `/contact` to the corresponding sections.
- DM Sans and Instrument Serif ship with their font licenses in `fonts/`.
