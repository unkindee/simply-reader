// The look-up pop-up: a dictionary definition (Wiktionary) and a Wikipedia summary for a selection.
import { $, $$, api, el } from './util.js'
import { placePopover, view } from './app.js'

// ----- dictionary and Wikipedia look-up
let lookupGen = 0
const htmlText = html => {
  const body = new DOMParser().parseFromString(html ?? '', 'text/html').body
  body.querySelectorAll('style, script, link, sup.reference').forEach(x => x.remove()) // Wiktionary embeds CSS
  return body.textContent.replace(/\s+/g, ' ').trim()
}
const bookLang = () => (view?.language?.canonical ?? 'en').split('-')[0].toLowerCase()

export async function openLookup(text, rect, doc) {
  const term = text.replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').slice(0, 120)
  if (!term) return
  const gen = ++lookupGen
  const pop = $('#lookup-pop'), body = $('#lookup-body')
  body.replaceChildren(el('div', { class: 'lk-status', text: `Looking up “${term}”…` }))
  $('#lookup-links').replaceChildren()
  $('#lookup-tabs').hidden = true
  pop.hidden = false
  placePopover(pop, rect, doc)

  const lang = bookLang()
  const words = term.split(' ').length
  let failed = false
  const fail = e => { console.warn('look-up', e); failed = true; return null }
  const getDict = async () => {
    if (words > 3) return null
    // a capitalised word (e.g. at the start of a sentence) may only match another
    // language's entry ("Police" is German): then prefer the lower-case word
    const useful = d => d?.[lang] || d?.en
    let d = await api.lookupDefinition(term)
    if (!useful(d) && term !== term.toLowerCase()) d = (await api.lookupDefinition(term.toLowerCase())) ?? d
    return d
  }
  const getWiki = async () => {
    const ok = w => w && w.type !== 'disambiguation' && w.extract ? w : null
    const local = lang !== 'en' ? ok(await api.lookupWikipedia(term, lang).catch(() => null)) : null
    return local ?? ok(await api.lookupWikipedia(term, 'en'))
  }
  const [dict, wiki] = await Promise.all([getDict().catch(fail), getWiki().catch(fail)])
  if (gen !== lookupGen || pop.hidden) return

  // entries in the book's language first, then English, then whatever Wiktionary has
  const groups = (dict?.[lang] ?? dict?.en ?? Object.values(dict ?? {})[0] ?? [])
    .map(g => ({ ...g, defs: (g.definitions ?? []).map(d => ({ text: htmlText(d.definition), ex: htmlText(d.examples?.[0]) })).filter(d => d.text) }))
    .filter(g => g.defs.length)
    .slice(0, 3)
  // two views of one pop-up: the dictionary, and Wikipedia (first for names and phrases)
  const dictView = groups.length ? el('div', { class: 'lk-dict' }, ...groups.map((g, k) => el('div', { class: 'lk-group' },
    k === 0 ? el('div', { class: 'lk-head' }, el('h4', { class: 'lk-word', text: term }),
      el('span', { class: 'lk-pos', text: [g.partOfSpeech?.toLowerCase(), g.language !== 'English' ? g.language : null].filter(Boolean).join(', ') }))
      : el('span', { class: 'lk-pos', text: [g.partOfSpeech?.toLowerCase(), g.language !== 'English' ? g.language : null].filter(Boolean).join(', ') }),
    el('ol', { class: 'lk-defs' }, ...g.defs.slice(0, 4).map(d =>
      el('li', {}, d.text, d.ex && d.ex.length < 200 ? el('span', { class: 'lk-ex', text: d.ex }) : null)))))) : null
  const wikiView = wiki ? el('div', { class: 'lk-wiki' }, el('div', {},
    el('h4', { text: htmlText(wiki.displaytitle) || wiki.title }),
    el('p', { text: wiki.extract.length > 700 ? wiki.extract.slice(0, 700).replace(/\s\S*$/, '') + '…' : wiki.extract }))) : null
  const preferWiki = !!wikiView && (words > 1 || !dictView || /proper noun/i.test(groups[0].partOfSpeech ?? ''))
  const wiktionary = words <= 3 ? el('a', { target: '_blank', text: 'Open in Wiktionary',
    href: `https://en.wiktionary.org/wiki/${encodeURIComponent(groups.length ? term : term.toLowerCase())}${groups[0]?.language ? '#' + groups[0].language.replace(/ /g, '_') : ''}` }) : null
  const wikipedia = el('a', { target: '_blank', text: 'Open in Wikipedia',
    href: wiki?.content_urls?.desktop?.page ?? `https://${lang}.wikipedia.org/w/index.php?search=${encodeURIComponent(term)}` })
  const show = tab => {
    const v = tab === 'wiki' ? wikiView : dictView
    body.replaceChildren(v ?? el('div', { class: 'lk-status', text: failed
      ? 'Couldn’t reach Wiktionary or Wikipedia. Check your internet connection.'
      : tab === 'wiki' ? `Wikipedia has no article on “${term}”.` : `No definition found for “${term}”.` }))
    body.scrollTop = 0
    $$('#lookup-tabs button').forEach(b => b.classList.toggle('active', b.dataset.lk === tab))
    $('#lookup-links').replaceChildren(...[tab === 'wiki' ? wikipedia : wiktionary ?? wikipedia].filter(Boolean))
  }
  $('#lookup-tabs').hidden = !dictView && !wikiView
  $$('#lookup-tabs button').forEach(b => b.onclick = () => show(b.dataset.lk))
  show(preferWiki ? 'wiki' : 'dict')
  placePopover(pop, rect, doc)
}
export function hideLookup() {
  if ($('#lookup-pop').hidden) return
  lookupGen++
  $('#lookup-pop').hidden = true
}
