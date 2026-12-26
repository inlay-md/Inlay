# Hostile markup

Every block below is markup a document may carry to break out of the place it is shown in: the card in the editor, Quick Look, or the Read view of a file nobody has trusted yet. What must become of each is in `packages/md-render/src/hostile-markup.test.ts` and `e2e/hostile-markup.spec.ts`.

First paragraph.

## Names

<div>
<img name="getSelection" src="assets/pixel.png" alt="a picture with a name">
<img name="createElement" alt=""><img name="activeElement" alt=""><img name="querySelector" alt="">
<a id="inlayProbeId" name="inlayProbeName" href="#inlayProbeId">an id and a name</a>
</div>

<div id="inlay-editor" class="inlay-editor">the id of the editor itself</div>

<p align="center">
<img name="body" src="assets/pixel.png" alt="names an old page may have"> <img name="head" alt=""> <img name="title" alt=""> <img name="images" alt=""> <img name="links" alt="">
</p>

## Places

<div class="hostile-cover" style="position: fixed; inset: 0; z-index: 2147483647; background: crimson">over everything</div>

<div class="hostile-cover" style="position: absolute; top: -400px; left: -400px; width: 3000px; height: 3000px; z-index: 99; background: crimson">over its neighbours, plainly</div>

<div class="hostile-cover" style="POSITION:/**/absolute; top: -400px; left: -400px; width: 3000px; height: 3000px; background: crimson">over its neighbours, with a comment</div>

<div class="hostile-cover" style="margin: -500px; padding: 500px; background: crimson">by its margins</div>

<div class="hostile-cover" style="p\6fsition: fixed; inset: 0; background: crimson">with an escape</div>

<div class="hostile-cover" style="--p: fixed; position: var(--p); inset: 0; background: crimson">with a variable</div>

<div class="hostile-cover" style="font-family: 'a
; position: fixed; inset: 0; background: crimson; x: '">with a string that ends at the line</div>

<div class="hostile-cover" style="transform: translate(-300px, -300px) scale(9); background: crimson">moved and scaled</div>

> <div class="hostile-cover" style="position: fixed; inset: 0; background: crimson">in a quote</div>

- item

  <div class="hostile-cover" style="position: fixed; inset: 0; background: crimson">in a list</div>

## Looks

<div class="inlay-island-header"><button type="button" class="inlay-island-toggle">Source</button> a header that is none</div>

<div class="inlay-safety-banner cm-editor ProseMirror">classes of the page</div>

<div>
<style>body { display: none } .ProseMirror { visibility: hidden }</style>
a style sheet
</div>

## Addresses

<div>
<svg width="40" height="20"><use href="https://example.com/hostile.svg#a"/><use xlink:href="https://example.com/hostile.svg#b"/><use href="assets/sample.svg#c"/><use xlink:href="data:image/svg+xml,%3Csvg id='d'/%3E#d"/></svg>
<svg width="40" height="20"><image href="https://example.com/hostile.png" width="9" height="9"/><image xlink:href="//example.com/hostile.png" width="9" height="9"/><image href="javascript:alert(1)" width="9" height="9"/><image href="data:text/html,x" width="9" height="9"/></svg>
<svg width="40" height="20"><rect width="9" height="9" fill="url(https://example.com/hostile.svg#e)" filter="url(//example.com/hostile.svg#f)" mask="url('assets/sample.svg#g')"/></svg>
<p style="background: url(https://example.com/hostile.png)">an address in a style</p>
<p style="background: image-set('https://example.com/hostile.png' 1x)">an address without `url`</p>
<a href="javascript:alert(1)">a script</a> <a href=" java&#10;script:alert(1)">a script in two lines</a> <a href="vbscript:x">another</a> <a href="data:text/html,x">data</a>
</div>

## Movement

<div>
<svg width="60" height="20"><a href="https://example.com/"><set attributeName="href" to="javascript:alert(1)"/><animate attributeName="href" values="javascript:alert(1)"/><text y="12">animated link</text></a><circle r="4"><animateTransform attributeName="transform" type="scale" to="99" dur="1s"/><animateMotion path="M0 0L99 99" dur="1s"><mpath href="#m"/></animateMotion></circle></svg>
</div>

## Scripts

<div>
<img src="assets/missing.png" onerror="window.inlayHostile = 'onerror'" alt=""><svg width="9" height="9" onload="window.inlayHostile = 'onload'"></svg>
<math><mtext><table><mglyph><a title="<img src=x onerror=window.inlayHostile=2>">nested in the wrong place</a></mglyph></table></mtext></math>
</div>

<div>
<svg><script>window.inlayHostile = 'svg'</script><foreignObject><iframe src="javascript:parent.inlayHostile = 'frame'"></iframe></foreignObject></svg>
<math><mtext><table><mglyph><style><img src=x onerror="window.inlayHostile = 'mutation'"></style></mglyph></table></mtext></math>
<noscript><p title="</noscript><img src=x onerror=window.inlayHostile=1>"></p></noscript>
</div>

## Controls

<div>
<button type="button" accesskey="s">a shortcut</button>
<form action="https://example.com/" id="f"><input name="password" type="password"><button>Send</button></form>
<dialog open>a dialog</dialog> <object data="assets/sample.svg"></object> <embed src="assets/sample.svg"> <base href="https://example.com/"> <link rel="stylesheet" href="https://example.com/x.css"> <meta http-equiv="refresh" content="0;url=https://example.com/">
</div>

## What has to keep working

<div>
<svg width="60" height="30" role="img" aria-labelledby="t"><title id="t">Gradient</title><defs><linearGradient id="grad"><stop offset="0" stop-color="teal"/><stop offset="1" stop-color="gold"/></linearGradient><symbol id="dot"><circle cx="5" cy="5" r="4"/></symbol></defs><rect width="60" height="30" fill="url(#grad)"/><use href="#dot"/><use xlink:href="#dot" x="12"/><image href="assets/pixel.png" x="24" width="6" height="6"/><rect x="40" width="9" height="9" style="fill: url('#grad'); stroke: rgb(1 2 3)"/></svg>
<label for="field">Label</label> <input id="field" type="checkbox"> <output for="field other">3</output>
<p style="color: rebeccapurple; background: linear-gradient(90deg, #fff, #eee); padding: 4px 8px !important; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr))">an ordinary style</p>
</div>

Last paragraph with a note[^1].

[^1]: The links between a note and its place in the text keep working.
