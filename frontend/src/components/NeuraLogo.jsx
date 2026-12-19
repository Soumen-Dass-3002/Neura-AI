import React from 'react';
import './NeuraLogo.css';

export default function NeuraLogo({ width }) {
  return (
    <span className="neura-logo" style={{ width }} role="img" aria-label="Neura AI">
      <img src="/neura-icon.svg" alt="" />
      <svg viewBox="447 364 446 296" aria-hidden="true" fill="#1d294a" fillRule="evenodd">
        <path d="M447 554V472H463L498 518V472H515V554H499L464 508V554Z" />
        <path d="M586 529H541C545 544 562 546 571 535L584 542C570 566 524 557 525 524C525 482 592 480 586 529ZM541 518H571C568 502 545 501 541 518Z" />
        <path d="M596 493H612V528C612 545 635 545 635 528V493H651V529C651 564 596 564 596 529Z" />
        <path d="M663 554V493H678V502Q684 490 699 493V509Q679 504 679 524V554Z" />
        <path d="M750 500V493H766V554H750V548C734 564 702 553 702 524C702 495 733 483 750 500ZM718 524C718 546 750 546 750 524C750 501 718 501 718 524Z" />
        <path d="M797 554 828 472H839L871 554H860L852 533H816L808 554ZM819 523H848L834 484ZM882 472H893V554H882Z" />
      </svg>
    </span>
  );
}
