const works = [...document.querySelectorAll("[data-painting]")];
const viewer = document.querySelector(".viewer");
const image = viewer.querySelector(".feature-image");
const title = viewer.querySelector("#painting-title");
const dimensions = viewer.querySelector("[data-dimensions]");
const counter = viewer.querySelector("[data-counter]");
const enlarge = viewer.querySelector("[data-enlarge]");
const controls = viewer.querySelector(".step-controls");
const dialog = document.querySelector("dialog");
const detailTitle = dialog.querySelector("h2");
const detailImage = dialog.querySelector("img");
let current = 0;

function showPainting(index) {
  works[current].removeAttribute("aria-current");
  current = (index + works.length) % works.length;

  const work = works[current];
  image.src = work.href;
  image.alt = work.dataset.description;
  title.textContent = work.querySelector(".work-title").textContent;
  dimensions.textContent = work.dataset.dimensions;
  counter.textContent = `${work.querySelector(".work-number").textContent} / ${works.length}`;
  enlarge.href = work.href;
  work.setAttribute("aria-current", "true");
}

function useDefaultLink(event) {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
}

works.forEach((work, index) => {
  work.addEventListener("click", (event) => {
    if (useDefaultLink(event)) return;

    event.preventDefault();
    showPainting(index);
    if (window.matchMedia("(max-width: 760px)").matches) {
      viewer.focus({ preventScroll: true });
      viewer.scrollIntoView({ block: "nearest" });
    }
  });
});

controls.hidden = false;
controls.addEventListener("click", (event) => {
  const button = event.target.closest("[data-step]");
  if (button) showPainting(current + Number(button.dataset.step));
});

viewer.addEventListener("keydown", (event) => {
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    showPainting(current + (event.key === "ArrowLeft" ? -1 : 1));
  }
});

enlarge.addEventListener("click", (event) => {
  if (useDefaultLink(event) || typeof dialog.showModal !== "function") return;

  event.preventDefault();
  detailImage.src = enlarge.href;
  detailImage.alt = image.alt;
  detailTitle.textContent = title.textContent;
  dialog.showModal();
});

dialog.addEventListener("click", (event) => {
  if (event.target === dialog) dialog.close();
});

dialog.addEventListener("close", () => enlarge.focus());
