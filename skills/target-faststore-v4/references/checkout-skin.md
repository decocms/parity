# FastStore v4: the branded checkout skin does not move with the code

Load when the checkout opens on a new account looking unbranded, blank, or with
missing payment icons, or before cutting over any migration that changes the VTEX
account.

The skin is not in the repository. It is two files, `checkout6-custom.css` and
`checkout6-custom.js`, published in the account's Portal files. A migration that
moves the storefront to another account leaves the skin behind: the new account
has a stub of about 200 bytes. Confirmed on three accounts.

## They are an atomic pair

The CSS hides containers that the JS rebuilds. Publishing the CSS alone gives a
blank checkout. Always upload both, and read both back.

## Procedure

1. Fetch the source account's custom checkout files from its public CDN (four
   files in the case seen: both `checkout6-custom` files and their companions).
2. Upload them through `/api/portal/pvt/sites/default/files/` (admin credentials).
3. Verify byte for byte by reading back what the account now serves.
4. The CDN caches the CSS for about 60 seconds, so a stale screenshot right after
   an upload is not proof the upload failed. Wait, then compare bytes.

## The account-name shim

The multi-country JS bundle gates payment icons, footer i18n and a few trackers on
literal `window.vtex.accountName` values. On the new account none match.

1. Grep the bundle for every use of `accountName` and confirm that no backend call
   is keyed on it (8 uses, all UI-only, in the case seen).
2. Prepend a one-line shim that reports the **source** account's name.
3. Absolutise the logo and footer links to the storefront host and repoint the
   favicon: the checkout is served from another host, so relative links navigate
   inside the checkout host and break.

## Verify

Open the checkout on the new account with a real cart: branded layout, payment
icons present, footer text in the right language, links land on the storefront.
Then compare the two published files against the source byte for byte.
