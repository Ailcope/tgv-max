/** Un écran du site. Son `element` est créé une fois ; `activate()` tourne à chaque affichage. */
export interface View {
  readonly id: string;
  readonly label: string;
  readonly element: HTMLElement;
  /** Appelée chaque fois que l'écran devient visible (premier chargement, taille de la carte…). */
  activate(): void;
  /** Appelée quand l'écran est quitté : il cesse d'interroger le relais. */
  deactivate(): void;
  /**
   * Les paramètres qui décrivent la recherche en cours, tels qu'ils voyageront
   * dans l'adresse de la page.
   */
  state(): Record<string, string>;
  /** L'inverse : reprendre une recherche lue dans l'adresse. */
  restore(params: Record<string, string>): void;
  /**
   * Posée par l'application, appelée par la vue quand sa recherche change.
   * C'est ce qui tient l'adresse à jour sans que la vue ait à connaître
   * l'application ni le format de l'ancre.
   */
  onStateChange?: () => void;
}
