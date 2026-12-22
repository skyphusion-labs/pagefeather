# Publishing plugin results (#2824)

Use HTTPS outside the explicit local test mode. Generate a separate
admin identity per site with the reserved pc1202.invalid domain.
Include its password in the private values file before login. Keep
cookies private. Do not add arbitrary cookie values to the row mask.

Identify an installed plugin by the complete file path in the admin
row's data-plugin attribute. A display name or an attribute ending in
the same letters does not identify it.

Compare the serialized row before and after masking. Refuse publication
if any byte changes. A replacement can still look like a valid build ID
and refer to a different build. Inspect the inputs privately before
retrying. Never copy an unmasked row into the public output.
