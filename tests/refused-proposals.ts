/**
 * Proposals a plugin's page may post that Lumovi refuses, each for a reason of its own (LMV-419):
 * as the text the page posts ("<PRESS>", "<TARGET>" and "<IN>" stand for tokens it holds), and
 * the refusal, in proposalProblem's words. (As text: a key `__proto__` of its own, or a number
 * JSON can't hold, is in what a page may send, and no object literal keeps them.) Each one's
 * `propose` is its own, the last one's aside: 0, which no answer can name.
 */
export const REFUSED: readonly { why: string; text: string; refusal: string }[] = [
  {
    why: 'propose.change: a list, not named values',
    text: '{"propose":1,"press":"<PRESS>","change":[]}',
    refusal: 'propose.change: should be named values',
  },
  {
    why: 'propose.change.action: not one of the four',
    text: '{"propose":2,"press":"<PRESS>","change":{"action":"replace","target":"<TARGET>"}}',
    refusal: 'propose.change.action: should be one of patch, create, delete, scale',
  },
  {
    why: 'propose.verb: a deletion has no verb of the page',
    text: '{"propose":3,"press":"<PRESS>","verb":"Remove","change":{"action":"delete","target":"<TARGET>"}}',
    refusal: 'propose.verb: a deletion’s button is Lumovi’s own',
  },
  {
    why: 'propose.verb: longer than 24 characters',
    text: '{"propose":4,"press":"<PRESS>","verb":"Apply this to every replica","change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.verb: is longer than 24 characters',
  },
  {
    why: 'propose.verb: two lines',
    text: '{"propose":5,"press":"<PRESS>","verb":"Apply\\nnow","change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.verb: should be one line of words',
  },
  {
    why: 'propose.verb: Not now! reads as the way out',
    text: '{"propose":6,"press":"<PRESS>","verb":"Not now!","change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal:
      'propose.verb: would read as the way out of the dialog (Cancel, Close, Back, Not now…)',
  },
  {
    why: 'propose.fields: text, not a list',
    text: '{"propose":7,"press":"<PRESS>","fields":"replicas","change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields: should be a list',
  },
  {
    why: 'fields[0].options: a choice whose options are text, not a list',
    text: '{"propose":8,"press":"<PRESS>","fields":[{"kind":"choice","key":"mode","label":"Mode","options":"fast, slow"}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].options: should be a list',
  },
  {
    why: 'fields[0].options[0]: a choice option that is text, not named values',
    text: '{"propose":9,"press":"<PRESS>","fields":[{"kind":"choice","key":"mode","label":"Mode","options":["fast","slow"]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].options[0]: should be named values',
  },
  {
    why: 'propose.fields: the same key twice',
    text: '{"propose":10,"press":"<PRESS>","fields":[{"kind":"text","key":"note","label":"note"},{"kind":"section","label":"More"},{"kind":"text","key":"note","label":"note"}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{"note":{"field":"note"}}}}}',
    refusal: 'propose.fields: each key once',
  },
  {
    why: 'fields[0].key: starts with a digit (passes text(40), not FIELD_KEY)',
    text: '{"propose":11,"press":"<PRESS>","fields":[{"kind":"text","key":"2fast","label":"2fast"}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].key: should be a name',
  },
  {
    why: 'fields[0].options[0].value: a picks option without a value',
    text: '{"propose":12,"press":"<PRESS>","fields":[{"kind":"picks","key":"kinds","label":"Kinds","options":[{"label":"Pods"}]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].options[0].value: is required',
  },
  {
    why: 'fields[0].options[0].value: a picks option value nested 21 lists deep (jsonProblem depth)',
    text: '{"propose":13,"press":"<PRESS>","fields":[{"kind":"picks","key":"kinds","label":"Kinds","options":[{"label":"Pods","value":[[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]]}]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal:
      'propose.fields[0].options[0].value[0][0][0][0][0][0][0][0][0][0][0][0][0][0][0][0][0][0][0][0][0]: is nested deeper than 20',
  },
  {
    why: 'fields[0].value: picks the same option twice',
    text: '{"propose":14,"press":"<PRESS>","fields":[{"kind":"picks","key":"kinds","label":"Kinds","options":[{"label":"Pods","value":"pods"}],"value":[0,0]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].value: names an option twice',
  },
  {
    why: 'fields[0].value: picks an option past its options',
    text: '{"propose":15,"press":"<PRESS>","fields":[{"kind":"picks","key":"kinds","label":"Kinds","options":[{"label":"Pods","value":"pods"},{"label":"Jobs","value":"jobs"}],"value":[2]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].value: should be its options’ places',
  },
  {
    why: 'fields[0]: a number whose min is above its max',
    text: '{"propose":16,"press":"<PRESS>","fields":[{"kind":"number","key":"count","label":"count","min":5,"max":1}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0]: its min is above its max',
  },
  {
    why: 'fields[0].value: a number starting past its max',
    text: '{"propose":17,"press":"<PRESS>","fields":[{"kind":"number","key":"count","label":"count","min":0,"max":5,"value":9}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].value: should be from 0 to 5',
  },
  {
    why: 'fields[1].value: a text starting longer than its most (after a text with a value and no most)',
    text: '{"propose":18,"press":"<PRESS>","fields":[{"kind":"text","key":"note","label":"note","value":"fine"},{"kind":"text","key":"tag","label":"tag","most":3,"value":"abcd"}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[1].value: is longer than its most',
  },
  {
    why: 'fields[0].options: a choice with one option',
    text: '{"propose":19,"press":"<PRESS>","fields":[{"kind":"choice","key":"mode","label":"Mode","options":[{"label":"Fast","value":"fast"}]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].options: should be two at least',
  },
  {
    why: 'fields[0].options[1].value: a choice option without a value',
    text: '{"propose":20,"press":"<PRESS>","fields":[{"kind":"choice","key":"mode","label":"Mode","options":[{"label":"Fast","value":"fast"},{"label":"Slow"}]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].options[1].value: is required',
  },
  {
    why: 'fields[0].options[0].value: a choice option value with a 254-character key',
    text: '{"propose":21,"press":"<PRESS>","fields":[{"kind":"choice","key":"mode","label":"Mode","options":[{"label":"Fast","value":{"kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk":1}},{"label":"Slow","value":"slow"}]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].options[0].value: has a key longer than 253',
  },
  {
    why: 'fields[0].value: a choice starting past its options',
    text: '{"propose":22,"press":"<PRESS>","fields":[{"kind":"choice","key":"mode","label":"Mode","options":[{"label":"Fast","value":"fast"},{"label":"Slow","value":"slow"}],"value":2}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].value: should be one of its options’ places',
  },
  {
    why: 'fields[0].shows: names no field',
    text: '{"propose":23,"press":"<PRESS>","fields":[{"kind":"switch","key":"retry","label":"Retry","shows":["limit"]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].shows: names no field limit',
  },
  {
    why: 'fields[1].shows: names a field before the switch',
    text: '{"propose":24,"press":"<PRESS>","fields":[{"kind":"number","key":"limit","label":"limit","min":0,"max":10},{"kind":"switch","key":"retry","label":"Retry","shows":["limit"]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[1].shows: limit should come after the switch',
  },
  {
    why: 'fields[1].shows: a field another switch already shows',
    text: '{"propose":25,"press":"<PRESS>","fields":[{"kind":"switch","key":"retry","label":"Retry","shows":["limit"]},{"kind":"switch","key":"again","label":"Again","shows":["limit"]},{"kind":"number","key":"limit","label":"limit","min":0,"max":10}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[1].shows: limit is shown by another switch',
  },
  {
    why: 'fields[0].values: one value, not two',
    text: '{"propose":26,"press":"<PRESS>","fields":[{"kind":"switch","key":"hook","label":"Hook","values":[true]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].values: should be two, what it fills off and on',
  },
  {
    why: 'fields[0].values[0][0]: a place inside a list naming no field',
    text: '{"propose":27,"press":"<PRESS>","fields":[{"kind":"switch","key":"hook","label":"Hook","values":[[{"field":"nope"}],false]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].values[0][0]: names no field nope',
  },
  {
    why: 'fields[1].values[0]: names a switch that fills values of its own',
    text: '{"propose":28,"press":"<PRESS>","fields":[{"kind":"switch","key":"dry","label":"Dry","values":[[1],2]},{"kind":"switch","key":"hook","label":"Hook","values":[{"field":"dry"},null]}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[1].values[0]: names a switch that fills values of its own',
  },
  {
    why: 'fields[0].verb: a switch verb of spaces',
    text: '{"propose":29,"press":"<PRESS>","fields":[{"kind":"switch","key":"dry","label":"Dry run","verb":"   "}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.fields[0].verb: should be one line of words',
  },
  {
    why: 'fields[0].verb: a switch verb "Never mind" reads as the way out',
    text: '{"propose":30,"press":"<PRESS>","fields":[{"kind":"switch","key":"dry","label":"Dry run","verb":"Never mind"}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal:
      'propose.fields[0].verb: would read as the way out of the dialog (Cancel, Close, Back, Not now…)',
  },
  {
    why: 'fields[0].verb: a switch verb on a deletion',
    text: '{"propose":31,"press":"<PRESS>","fields":[{"kind":"switch","key":"force","label":"Force","verb":"Force"}],"change":{"action":"delete","target":"<TARGET>"}}',
    refusal: 'propose.fields[0].verb: a deletion’s button is Lumovi’s own',
  },
  {
    why: 'propose.harm: named values, not a list',
    text: '{"propose":32,"press":"<PRESS>","harm":{"says":"Deletes the volume"},"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.harm: should be a list',
  },
  {
    why: 'harm[0].path: a slash path, not names with dots',
    text: '{"propose":33,"press":"<PRESS>","harm":[{"path":"spec/prune","says":"Prunes"}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.harm[0].path: should be names with dots between, as its file’s harm says it',
  },
  {
    why: 'harm[0]: neither says nor path',
    text: '{"propose":34,"press":"<PRESS>","harm":[{"verb":"Prune"}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.harm[0]: says what harm it does, or names its file’s harm by its path',
  },
  {
    why: 'harm[0].verb: Cancel reads as the way out',
    text: '{"propose":35,"press":"<PRESS>","harm":[{"says":"Drops every replica","verb":"Cancel"}],"change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose.harm[0].verb: would read as the way out of the dialog',
  },
  {
    why: 'change.in: a create in something not a token',
    text: '{"propose":36,"press":"<PRESS>","change":{"action":"create","kind":"example.com/Widget","in":"default/widget","object":{"metadata":{"name":"w"}}}}',
    refusal: 'propose.change.in: should be an object Lumovi named',
  },
  {
    why: 'change.object: a create in a held object, with no object (jsonProblem: undefined is not plain JSON)',
    text: '{"propose":37,"press":"<PRESS>","change":{"action":"create","kind":"example.com/Widget","in":"<IN>"}}',
    refusal: 'propose.change.object: should be plain JSON',
  },
  {
    why: 'change.object.metadata: a create with no metadata, so no name or generateName',
    text: '{"propose":38,"press":"<PRESS>","change":{"action":"create","kind":"example.com/Widget","object":{"spec":{"size":1}}}}',
    refusal: 'propose.change.object.metadata: should have a name or a generateName',
  },
  {
    why: 'change.target: a path, not a token',
    text: '{"propose":39,"press":"<PRESS>","change":{"action":"patch","target":"../widget","patch":{"spec":{}}}}',
    refusal: 'propose.change.target: should be an object Lumovi named',
  },
  {
    why: 'change.patch: the whole patch is a field’s place',
    text: '{"propose":40,"press":"<PRESS>","fields":[{"kind":"text","key":"note","label":"note"}],"change":{"action":"patch","target":"<TARGET>","patch":{"field":"note"}}}',
    refusal: 'propose.change.patch: a field can’t stand for the whole of it',
  },
  {
    why: 'change.patch.metadata: the whole metadata is a field’s place',
    text: '{"propose":41,"press":"<PRESS>","fields":[{"kind":"text","key":"note","label":"note"}],"change":{"action":"patch","target":"<TARGET>","patch":{"metadata":{"field":"note"}}}}',
    refusal: 'propose.change.patch.metadata: a field can’t stand for the whole of it',
  },
  {
    why: 'change.patch: an own "__proto__" key (JSON.parse keeps it as a key)',
    text: '{"propose":42,"press":"<PRESS>","change":{"action":"patch","target":"<TARGET>","patch":{"__proto__":{"polluted":true}}}}',
    refusal: 'propose.change.patch: has a key no object may have',
  },
  {
    why: 'change.patch.spec.template: a nested place naming no field',
    text: '{"propose":43,"press":"<PRESS>","change":{"action":"patch","target":"<TARGET>","patch":{"spec":{"template":{"field":"nope"}}}}}',
    refusal: 'propose.change.patch.spec.template: names no field nope',
  },
  {
    why: 'change.patch: a string, not named values (passes jsonProblem, refused by writtenProblem)',
    text: '{"propose":44,"press":"<PRESS>","change":{"action":"patch","target":"<TARGET>","patch":"spec.replicas=3"}}',
    refusal: 'propose.change.patch: should be named values',
  },
  {
    why: 'change.patch.status: writes status',
    text: '{"propose":45,"press":"<PRESS>","change":{"action":"patch","target":"<TARGET>","patch":{"status":{"phase":"Done"}}}}',
    refusal: 'propose.change.patch.status: isn’t a plugin’s to write',
  },
  {
    why: 'change.patch.metadata: a list, not named values',
    text: '{"propose":46,"press":"<PRESS>","change":{"action":"patch","target":"<TARGET>","patch":{"metadata":[]}}}',
    refusal: 'propose.change.patch.metadata: should be named values',
  },
  {
    why: 'change.patch: a place at depth 20 (jsonProblem passes it; writtenProblem counts its key at 21)',
    text: '{"propose":47,"press":"<PRESS>","fields":[{"kind":"number","key":"count","label":"count","min":0,"max":10}],"change":{"action":"patch","target":"<TARGET>","patch":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"field":"count"}}}}}}}}}}}}}}}}}}}}}}}',
    refusal: 'propose.change.patch: is nested deeper than 20',
  },
  {
    why: 'change.replicas: a place naming no field',
    text: '{"propose":48,"press":"<PRESS>","change":{"action":"scale","target":"<TARGET>","replicas":{"field":"count"}}}',
    refusal: 'propose.change.replicas: names no field count',
  },
  {
    why: 'change.replicas: past 10000',
    text: '{"propose":49,"press":"<PRESS>","change":{"action":"scale","target":"<TARGET>","replicas":20000}}',
    refusal: 'propose.change.replicas: should be from 0 to 10000',
  },
  {
    why: 'propose.fields: a field that goes nowhere (a scale whose replicas are another field’s)',
    text: '{"propose":50,"press":"<PRESS>","fields":[{"kind":"number","key":"count","label":"count","min":0,"max":10},{"kind":"text","key":"note","label":"note"}],"change":{"action":"scale","target":"<TARGET>","replicas":{"field":"count"}}}',
    refusal: 'propose.fields: note goes nowhere in the change',
  },
  {
    why: 'propose.fields: a scale to 3 that passes every check but leaves a field unused (verb, harm verb, choice and picks values pass)',
    text: '{"propose":51,"press":"<PRESS>","verb":"Scale up","harm":[{"says":"Restarts every pod","verb":"Restart"},{"path":"spec.replicas","detail":"all of them"}],"fields":[{"kind":"text","key":"reason","label":"reason"},{"kind":"choice","key":"mode","label":"Mode","options":[{"label":"Fast","value":"fast"},{"label":"Slow","value":2}],"value":1},{"kind":"picks","key":"kinds","label":"Kinds","options":[{"label":"Fast","value":"fast"},{"label":"Slow","value":2}],"value":[0]}],"change":{"action":"scale","target":"<TARGET>","replicas":3}}',
    refusal: 'propose.fields: reason goes nowhere in the change',
  },
  {
    why: 'propose.fields: a create in a held object, named, with lists and a switch verb that pass, and a field unused',
    text: '{"propose":52,"press":"<PRESS>","verb":"Create widget","fields":[{"kind":"switch","key":"dry","label":"Dry run","verb":"Dry run"},{"kind":"number","key":"size","label":"size","min":0,"max":10},{"kind":"text","key":"extra","label":"extra"}],"change":{"action":"create","kind":"example.com/Widget","in":"<IN>","object":{"metadata":{"generateName":"widget-"},"spec":{"dryRun":{"field":"dry"},"sizes":[1,"a",[true,null],{"field":"size"}]}}}}',
    refusal: 'propose.fields: extra goes nowhere in the change',
  },
  {
    why: 'propose.fields: a patch whose body passes every check, with a field unused',
    text: '{"propose":53,"press":"<PRESS>","fields":[{"kind":"number","key":"count","label":"count","min":0,"max":10},{"kind":"text","key":"spare","label":"spare"}],"change":{"action":"patch","target":"<TARGET>","patch":{"metadata":{"labels":{"tier":"web"}},"spec":{"replicas":{"field":"count"},"list":[0.5,"x"]}}}}',
    refusal: 'propose.fields: spare goes nowhere in the change',
  },
  {
    why: 'change.patch.spec.replicas: 1e999 in the text reads as Infinity, not a number JSON may hold',
    text: '{"propose":54,"press":"<PRESS>","change":{"action":"patch","target":"<TARGET>","patch":{"spec":{"replicas":1e999}}}}',
    refusal: 'propose.change.patch.spec.replicas: should be a number',
  },
  {
    why: 'propose: 0 is not a whole number from 1 (no answer can name it)',
    text: '{"propose":0,"press":"<PRESS>","change":{"action":"patch","target":"<TARGET>","patch":{"spec":{}}}}',
    refusal: 'propose: should be a whole number, which its answer names',
  },
]
