# Comment opener before a script

This document names the HTML comment opener `<!--` in code and never closes it. A `<script` tag follows further down. Placed inside a script element, that pair puts an HTML tokenizer into its double-escaped state, where the element's own closing tag no longer ends it.

```html
<!-- an opener with no end
<script>console.log('only an example');</script>
```

<p id="embed-probe">The script has not run.</p>

<script>
  document.getElementById('embed-probe').textContent = 'The script ran.';
</script>

The last paragraph renders after all of it.
