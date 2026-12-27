const lightbox = document.querySelector(".lightbox");
const works = [...document.querySelectorAll("[data-work]")];
const feature = document.querySelector("[data-feature]");
const display = lightbox.querySelector("img");
const caption = lightbox.querySelector("figcaption");
const closeButton = lightbox.querySelector(".lightbox-close");
let active = 0;
let opener;

function showWork(index) {
  active = (index + works.length) % works.length;
  const work = works[active];
  const image = work.querySelector("img");

  display.src = work.href;
  display.alt = image.alt;
  caption.textContent = `Painting ${active + 1} of ${works.length}`;
}

function openWork(event, index) {
  if (typeof lightbox.showModal !== "function" || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
    return;
  }

  event.preventDefault();
  opener = event.currentTarget;
  showWork(index);
  lightbox.showModal();
}

works.forEach((work, index) => {
  work.addEventListener("click", (event) => openWork(event, index));
});

feature.addEventListener("click", (event) => {
  const index = works.findIndex((work) => work.href === feature.href);

  if (index !== -1) {
    openWork(event, index);
  }
});

lightbox.querySelectorAll("[data-step]").forEach((button) => {
  button.addEventListener("click", () => showWork(active + Number(button.dataset.step)));
});

lightbox.addEventListener("keydown", (event) => {
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    showWork(active + (event.key === "ArrowLeft" ? -1 : 1));
  }
});

closeButton.addEventListener("click", () => lightbox.close());
lightbox.addEventListener("click", (event) => {
  if (event.target === lightbox) {
    lightbox.close();
  }
});
lightbox.addEventListener("close", () => opener?.focus());
