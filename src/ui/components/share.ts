import { button } from "../dom";

const LABEL = "Copier le lien";

/** Copie l'adresse, qui porte la recherche affichée ; dit quoi faire si c'est refusé. */
export function copyLinkButton(): HTMLButtonElement {
  const btn = button(LABEL, "link", () => {
    void navigator.clipboard
      .writeText(location.href)
      .then(() => say("Lien copié"))
      .catch(() => say("Copiez l'adresse de la page"));
  });
  let timer = 0;
  const say = (text: string): void => {
    btn.textContent = text;
    clearTimeout(timer);
    timer = window.setTimeout(() => (btn.textContent = LABEL), 2200);
  };
  return btn;
}
