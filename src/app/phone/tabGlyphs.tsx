import React from "react";

// The phone's tabs on iOS draw filled glyphs, as the system's tab bars do: lucide's outlines (24 grid, 2 px
// stroke) filled and stroked, so that they keep the outline's size, and their holes cut out by a mask.

interface GlyphProps {
    size?: number;
}

function Glyph({ size = 24, shape, holes }: GlyphProps & { shape: React.ReactNode; holes?: React.ReactNode }) {
    const id = `tab-glyph-${React.useId().replace(/[^\w-]/g, "")}`;
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="currentColor"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            {holes ? (
                <mask id={id} maskUnits="userSpaceOnUse" x="-1" y="-1" width="26" height="26">
                    <rect x="-1" y="-1" width="26" height="26" fill="#fff" stroke="none" />
                    <g fill="#000" stroke="none">
                        {holes}
                    </g>
                </mask>
            ) : null}
            <g mask={holes ? `url(#${id})` : undefined}>{shape}</g>
        </svg>
    );
}

export const HouseFill: React.FC<GlyphProps> = (props) => (
    <Glyph
        {...props}
        shape={<path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />}
        holes={<path d="M10 23v-6.5a2 2 0 0 1 4 0V23z" />}
    />
);

export const MessageFill: React.FC<GlyphProps> = (props) => (
    <Glyph
        {...props}
        shape={
            <path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719z" />
        }
    />
);

export const BellFill: React.FC<GlyphProps> = (props) => (
    <Glyph
        {...props}
        shape={
            <>
                <path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326z" />
                <path d="M10.268 21a2 2 0 0 0 3.464 0z" />
            </>
        }
    />
);

export const NewspaperFill: React.FC<GlyphProps> = (props) => (
    <Glyph
        {...props}
        shape={<path d="M8 2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h2V4a2 2 0 0 1 2-2z" />}
        holes={
            <>
                <rect x="10" y="6" width="8" height="4" rx="1" />
                <path d="M10 14h8M10 18h5" stroke="#000" strokeWidth={2} />
                <path d="M6 10.5V20a2 2 0 0 1-2 2" stroke="#000" strokeWidth={1.5} fill="none" />
            </>
        }
    />
);

export const GearFill: React.FC<GlyphProps> = (props) => (
    <Glyph
        {...props}
        shape={
            <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915z" />
        }
        holes={<circle cx="12" cy="12" r="3" />}
    />
);
