import { useEffect, useRef, useState } from "react";
import { SocialBrandIcon } from "./ProfileView.js";
import { PRESET_PLATFORMS, changeLinkPlatform, savedWebsitePosition, type EditableProfileLink, type ProfileLinkFields } from "./profile-links.js";
import { SvgCheckIcon, SvgChevronDown, SvgCloseIcon, SvgGlobeIcon, SvgLinkIcon, SvgPlusIcon, SvgTagIcon, SvgTrashIcon } from "./studio-icons.js";

export function ProfileLinksEditor({ value, onChange }: {
  value: ProfileLinkFields;
  onChange: (changes: Partial<ProfileLinkFields>) => void;
}) {
  const [openPlatformIndex, setOpenPlatformIndex] = useState<number | null>(null);
  const [hasSavedWebsite, setHasSavedWebsite] = useState(() => Boolean(value.website.trim()));
  const platformMenuRef = useRef<HTMLDivElement>(null);
  const websitePosition = savedWebsitePosition(value);
  const linkPositions = value.links.map((_, index) => index);
  if (value.website.trim()) linkPositions.splice(websitePosition, 0, -1);

  useEffect(() => {
    if (openPlatformIndex === null) return;
    platformMenuRef.current?.querySelector("button")?.focus({ preventScroll: true });
    const onDocClick = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest(".studio-platform-picker")) {
        setOpenPlatformIndex(null);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [openPlatformIndex]);

  function updateLink(index: number, fields: Partial<EditableProfileLink>) {
    onChange({ links: value.links.map((link, i) => i === index ? { ...link, ...fields } : link) });
  }

  function moveLink(index: number, position: number) {
    const positions = linkPositions.filter(item => item !== index);
    positions.splice(position, 0, index);
    onChange({
      links: positions.flatMap(item => item === -1 ? [] : [value.links[item]!]),
      ...(value.website.trim() ? { modeContent: { websiteSortOrder: positions.indexOf(-1) } } : {}),
    });
    setOpenPlatformIndex(null);
  }

  return (
    <fieldset className="studio-card studio-social-fieldset">
      <legend className="studio-card-legend">
        <span className="studio-legend-icon"><SvgGlobeIcon size={14} /></span>
        <span>Social &amp; other links</span>
      </legend>

      <div className="studio-links-header">
        <p className="studio-card-helper">Add your social channels, messaging apps, and website links:</p>
        <span className="studio-links-counter">{value.links.length} / 12 {hasSavedWebsite ? "additional links" : "links"}</span>
      </div>

      {linkPositions.length > 1 && (
        <details className="studio-link-order">
          <summary>Display order</summary>
          <ol>
            {linkPositions.map((index, position) => {
              const label = index === -1
                ? value.modeContent?.websiteLabel?.trim() || value.website.trim()
                : value.links[index]?.label.trim() || `Link ${index + 1}`;
              return (
                <li key={index}>
                  <span>{label}</span>
                  <select
                    aria-label={`Position of ${label}`}
                    value={position}
                    onChange={event => moveLink(index, Number(event.target.value))}
                  >
                    {linkPositions.map((_, slot) => <option key={slot} value={slot}>{slot + 1}</option>)}
                  </select>
                </li>
              );
            })}
          </ol>
        </details>
      )}

      {(hasSavedWebsite || value.links.length > 0) && (
        <div className="studio-links-table-header" aria-hidden="true">
          <span className="col-platform"><SvgGlobeIcon size={11} /> Platform</span>
          <span className="col-label"><SvgTagIcon size={11} /> Label</span>
          <span className="col-url"><SvgLinkIcon size={11} /> URL</span>
          <span className="col-action">Action</span>
        </div>
      )}

      {hasSavedWebsite && (
        <div className="studio-link-item" role="group" aria-label="Saved website">
          <span className="studio-website-kind"><SvgGlobeIcon size={14} /> Website</span>
          <div className="studio-link-field studio-link-label-col">
            <span className="studio-mobile-field-tag" aria-hidden="true"><SvgTagIcon size={11} /> Label</span>
            <input
              aria-label="Website label"
              maxLength={60}
              value={value.modeContent?.websiteLabel ?? ""}
              onChange={event => onChange({ modeContent: { websiteLabel: event.target.value } })}
            />
          </div>
          <div className="studio-link-field studio-link-url-col">
            <span className="studio-mobile-field-tag" aria-hidden="true"><SvgLinkIcon size={11} /> URL</span>
            <input
              aria-label="Website URL"
              type="url"
              maxLength={500}
              value={value.website}
              onChange={event => onChange({ website: event.target.value })}
            />
          </div>
          <button
            type="button"
            className="quiet studio-btn-remove"
            aria-label="Remove website"
            title="Remove website"
            disabled={!value.website && !value.modeContent?.websiteLabel}
            onClick={() => {
              setHasSavedWebsite(false);
              onChange({ website: "", modeContent: { websiteLabel: "", websiteSortOrder: 0 } });
            }}
          >
            <SvgTrashIcon size={15} />
          </button>
        </div>
      )}

      {value.links.length === 0 && !hasSavedWebsite && (
        <div className="studio-links-empty">
          <p>No links added yet. Click &quot;Add link&quot; below to add Facebook, Instagram, LinkedIn, YouTube, or your website.</p>
        </div>
      )}
      {value.links.map((link, index) => {
        const platform = PRESET_PLATFORMS.find(p => p.id === link.platform);
        return (
          <div className="studio-link-item studio-link-single-row" key={link.id ?? index}>
            <div className="studio-platform-picker" onKeyDown={event => {
              if (event.key !== "Escape" || openPlatformIndex !== index) return;
              event.preventDefault();
              event.stopPropagation();
              setOpenPlatformIndex(null);
              event.currentTarget.querySelector<HTMLButtonElement>(".studio-platform-trigger")?.focus();
            }}>
              <button
                type="button"
                className="studio-platform-trigger"
                onClick={() => setOpenPlatformIndex(openPlatformIndex === index ? null : index)}
                aria-expanded={openPlatformIndex === index}
                aria-label={`Link ${index + 1} platform: ${platform?.label ?? "Select platform"}`}
                title={platform?.label ?? "Select platform"}
              >
                {platform && (
                  <span className="platform-trigger-badge">
                    <SocialBrandIcon kind={platform.id} size={22} />
                  </span>
                )}
                <span className="platform-trigger-name">{platform?.shortLabel ?? "Select platform"}</span>
                <span className={`platform-trigger-arrow ${openPlatformIndex === index ? "is-open" : ""}`}>
                  <SvgChevronDown size={14} />
                </span>
              </button>

              {openPlatformIndex === index && (
                <div className="studio-platform-popover" role="group" aria-label="Platform choices" ref={platformMenuRef}>
                  <div className="platform-popover-header">
                    <span>Select platform</span>
                    <button
                      type="button"
                      className="platform-popover-close"
                      onClick={event => {
                        event.currentTarget.closest(".studio-platform-picker")
                          ?.querySelector<HTMLButtonElement>(".studio-platform-trigger")?.focus();
                        setOpenPlatformIndex(null);
                      }}
                      aria-label="Close"
                    >
                      <SvgCloseIcon size={12} />
                    </button>
                  </div>
                  <div className="platform-popover-grid">
                    {PRESET_PLATFORMS.map(p => {
                      const isSelected = link.platform === p.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          aria-pressed={isSelected}
                          className={`platform-popover-item is-${p.id} ${isSelected ? "is-selected" : ""}`}
                          onClick={event => {
                            event.currentTarget.closest(".studio-platform-picker")
                              ?.querySelector<HTMLButtonElement>(".studio-platform-trigger")?.focus();
                            updateLink(index, changeLinkPlatform(link, p.id));
                            setOpenPlatformIndex(null);
                          }}
                        >
                          <span className="popover-item-icon">
                            <SocialBrandIcon kind={p.id} size={20} />
                          </span>
                          <span className="popover-item-label">{p.label}</span>
                          {isSelected && (
                            <span className="popover-item-check">
                              <SvgCheckIcon size={12} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="studio-link-field studio-link-label-col">
              <span className="studio-mobile-field-tag" aria-hidden="true">
                <SvgTagIcon size={11} /> Label
              </span>
              <input
                required={Boolean(link.url.trim() || link.label.trim())}
                maxLength={40}
                value={link.label}
                aria-label={`Link ${index + 1} label`}
                onChange={event => updateLink(index, { label: event.target.value })}
              />
            </div>

            <div className="studio-link-field studio-link-url-col">
              <span className="studio-mobile-field-tag" aria-hidden="true">
                <SvgLinkIcon size={11} /> URL
              </span>
              <input
                required={Boolean(link.url.trim() || link.label.trim())}
                type="url"
                maxLength={500}
                value={link.url}
                aria-label={`Link ${index + 1} URL`}
                onChange={event => updateLink(index, { url: event.target.value })}
              />
            </div>

            <button
              type="button"
              className="quiet studio-btn-remove"
              onClick={() => {
                onChange({
                  links: value.links.filter((_, i) => i !== index),
                  ...(value.website.trim() && index < websitePosition
                    ? { modeContent: { websiteSortOrder: websitePosition - 1 } }
                    : {}),
                });
                setOpenPlatformIndex(null);
              }}
              title="Remove link"
              aria-label={`Remove link ${index + 1}`}
            >
              <SvgTrashIcon size={15} />
              <span className="sr-only">Remove link</span>
            </button>
          </div>
        );
      })}

      <button
        type="button"
        className="quiet studio-btn-add"
        disabled={value.links.length >= 12}
        onClick={() => {
          if (value.links.length >= 12) return;
          const nextIdx = value.links.length;
          onChange({ links: [...value.links, { label: "", url: "", sortOrder: nextIdx, active: true }] });
          setOpenPlatformIndex(nextIdx);
        }}
      >
        <SvgPlusIcon size={14} />
        <span>Add link</span>
      </button>
    </fieldset>
  );
}
