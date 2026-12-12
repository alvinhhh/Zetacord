'use strict';

const { createHash, randomInt } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { surface, png } = require('../drawing');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits: P,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { fail } = require('../administration/common');
const economy = require('../engagement/store');

let dictionary;
function validWord(guess) {
  dictionary ??= new Set(fs.readFileSync(path.join(__dirname, 'wordle-words.txt'), 'utf8')
    .trim().split(/\r?\n/).filter(Boolean));
  return dictionary.has(guess);
}

const TARGETS = [
  'about', 'above', 'actor', 'acute', 'admit', 'adopt', 'adult', 'after', 'again', 'agent',
  'agree', 'ahead', 'alarm', 'album', 'alert', 'alien', 'align', 'alike', 'alive', 'allow',
  'alone', 'along', 'alter', 'amber', 'amend', 'amuse', 'angel', 'anger', 'angle', 'angry',
  'ankle', 'apple', 'apply', 'arena', 'argue', 'arise', 'armor', 'aroma', 'arrow', 'aside',
  'asset', 'atlas', 'attic', 'audio', 'audit', 'avoid', 'await', 'awake', 'award', 'aware',
  'badge', 'badly', 'bagel', 'baker', 'balmy', 'banjo', 'basic', 'basil', 'basin', 'batch',
  'beach', 'beard', 'beast', 'begin', 'being', 'belly', 'below', 'bench', 'berry', 'birth',
  'bison', 'black', 'blade', 'blame', 'blank', 'blast', 'blaze', 'bleak', 'blend', 'bless',
  'blind', 'blink', 'bliss', 'block', 'bloom', 'blown', 'board', 'boast', 'bonus', 'boost',
  'booth', 'bound', 'boxer', 'brace', 'brain', 'brake', 'brand', 'brass', 'brave', 'bread',
  'break', 'breed', 'briar', 'brick', 'bride', 'brief', 'brine', 'bring', 'brink', 'brisk',
  'broad', 'broil', 'broke', 'brook', 'broom', 'broth', 'brown', 'brush', 'buddy', 'budge',
  'bugle', 'build', 'built', 'bulge', 'bunch', 'bunny', 'burst', 'cabin', 'cable', 'cacao',
  'cache', 'cacti', 'cadet', 'camel', 'cameo', 'canal', 'candy', 'canny', 'canoe', 'canon',
  'caper', 'cargo', 'carol', 'carry', 'carve', 'catch', 'cater', 'cause', 'cedar', 'chain',
  'chair', 'chalk', 'champ', 'chant', 'chaos', 'charm', 'chart', 'chase', 'cheap', 'cheat',
  'check', 'cheek', 'cheer', 'chess', 'chest', 'chick', 'chief', 'child', 'chili', 'chill',
  'chime', 'chimp', 'china', 'chirp', 'chive', 'choir', 'choke', 'chord', 'chore', 'chose',
  'cider', 'cigar', 'cinch', 'circa', 'civic', 'civil', 'clack', 'claim', 'clamp', 'clang',
  'clank', 'clash', 'clasp', 'class', 'clean', 'clear', 'cleat', 'cleft', 'clerk', 'click',
  'cliff', 'climb', 'cling', 'cloak', 'clock', 'clone', 'close', 'cloth', 'cloud', 'clout',
  'clove', 'clown', 'clubs', 'cluck', 'clump', 'clung', 'coach', 'coast', 'cobra', 'cocoa',
  'colon', 'color', 'comet', 'comic', 'comma', 'conch', 'condo', 'coral', 'corny', 'couch',
  'cough', 'could', 'count', 'coupe', 'court', 'coven', 'cover', 'covet', 'cower', 'coyly',
  'craft', 'cramp', 'crane', 'crank', 'crash', 'crass', 'crate', 'crave', 'crawl', 'craze',
  'crazy', 'creak', 'cream', 'credo', 'creed', 'creek', 'creep', 'creme', 'crepe', 'crest',
  'crick', 'cried', 'crime', 'crimp', 'crisp', 'croak', 'crock', 'crone', 'crony', 'crook',
  'cross', 'croup', 'crowd', 'crown', 'crude', 'cruel', 'crumb', 'crush', 'crust', 'crypt',
  'cubic', 'cumin', 'cupid', 'curio', 'curly', 'curry', 'curse', 'curve', 'curvy', 'cushy',
  'cycle', 'cynic', 'daddy', 'daily', 'dairy', 'daisy', 'dally', 'dance', 'dandy', 'datum',
  'daunt', 'dealt', 'death', 'debar', 'debit', 'debug', 'debut', 'decal', 'decay', 'decor',
  'decoy', 'decry', 'defer', 'deign', 'deity', 'delay', 'delta', 'delve', 'demon', 'demur',
  'denim', 'dense', 'depot', 'depth', 'derby', 'deter', 'detox', 'deuce', 'devil', 'diary',
  'dicey', 'digit', 'dilly', 'dimly', 'diner', 'dingo', 'dingy', 'diode', 'dirge', 'dirty',
  'disco', 'ditch', 'ditto', 'ditty', 'diver', 'dizzy', 'dodge', 'dodgy', 'dogma', 'doing',
  'dolly', 'donor', 'donut', 'dopey', 'doubt', 'dough', 'dowdy', 'dowel', 'downy', 'dowry',
  'dozen', 'draft', 'drain', 'drake', 'drama', 'drank', 'drape', 'drawl', 'drawn', 'dread',
  'dream', 'dress', 'dried', 'drier', 'drift', 'drill', 'drink', 'drive', 'droit', 'droll',
  'drone', 'drool', 'droop', 'dross', 'drove', 'drown', 'druid', 'drunk', 'dryer', 'dryly',
  'duchy', 'dully', 'dummy', 'dumpy', 'dunce', 'dusky', 'dusty', 'dutch', 'duvet', 'dwarf',
  'dwell', 'dwelt', 'dying', 'eager', 'eagle', 'early', 'earth', 'easel', 'eaten', 'eater',
  'ebony', 'eclat', 'edict', 'edify', 'eerie', 'egret', 'eight', 'eject', 'eking', 'elate',
  'elbow', 'elder', 'elect', 'elegy', 'elfin', 'elide', 'elite', 'elope', 'elude', 'email',
  'embed', 'ember', 'emcee', 'empty', 'enact', 'endow', 'enema', 'enemy', 'enjoy', 'ennui',
  'ensue', 'enter', 'entry', 'envoy', 'epoch', 'epoxy', 'equal', 'equip', 'erase', 'erect',
  'erode', 'error', 'erupt', 'essay', 'ester', 'ether', 'ethic', 'ethos', 'etude', 'evade',
  'event', 'every', 'evict', 'evoke', 'exact', 'exalt', 'excel', 'exert', 'exile', 'exist',
  'expel', 'extol', 'extra', 'exult', 'eying', 'fable', 'facet', 'faint', 'fairy', 'faith',
  'false', 'fancy', 'fanny', 'farce', 'fatal', 'fatty', 'fault', 'fauna', 'favor', 'feast',
  'fecal', 'feign', 'fella', 'felon', 'femme', 'femur', 'fence', 'feral', 'ferry', 'fetal',
  'fetch', 'fetid', 'fetus', 'fever', 'fewer', 'fiber', 'fibre', 'ficus', 'field', 'fiend',
  'fiery', 'fifth', 'fifty', 'fight', 'filer', 'filet', 'filly', 'filmy', 'filth', 'final',
  'finch', 'finer', 'first', 'fishy', 'fixer', 'fizzy', 'fjord', 'flack', 'flail', 'flair',
  'flake', 'flaky', 'flame', 'flank', 'flare', 'flash', 'flask', 'fleck', 'fleet', 'flesh',
  'flick', 'flier', 'fling', 'flint', 'flirt', 'float', 'flock', 'flood', 'floor', 'flora',
  'floss', 'flour', 'flout', 'flown', 'fluff', 'fluid', 'fluke', 'flume', 'flung', 'flunk',
  'flush', 'flute', 'flyer', 'foamy', 'focal', 'focus', 'foggy', 'foist', 'folio', 'folly',
  'foray', 'force', 'forge', 'forgo', 'forte', 'forth', 'forty', 'forum', 'found', 'foyer',
  'frail', 'frame', 'frank', 'fraud', 'freak', 'freed', 'freer', 'fresh', 'friar', 'fried',
  'frill', 'frisk', 'fritz', 'frock', 'frond', 'front', 'frost', 'froth', 'frown', 'froze',
  'fruit', 'fudge', 'fugue', 'fully', 'fungi', 'funky', 'funny', 'furor', 'furry', 'fussy',
  'fuzzy', 'gaffe', 'gaily', 'gamer', 'gamma', 'gamut', 'gassy', 'gaudy', 'gauge', 'gaunt',
  'gauze', 'gavel', 'gawky', 'gayer', 'gayly', 'gazer', 'gecko', 'geeky', 'geese', 'genie',
  'genre', 'ghost', 'ghoul', 'giant', 'giddy', 'gipsy', 'girly', 'girth', 'given', 'giver',
  'glade', 'gland', 'glare', 'glass', 'glaze', 'gleam', 'glean', 'glide', 'glint', 'gloat',
  'globe', 'gloom', 'glory', 'gloss', 'glove', 'glyph', 'gnash', 'gnome', 'godly', 'going',
  'golem', 'golly', 'gonad', 'goner', 'goody', 'gooey', 'goofy', 'goose', 'gorge', 'gouge',
  'gourd', 'grace', 'grade', 'graft', 'grail', 'grain', 'grand', 'grant', 'grape', 'graph',
  'grasp', 'grass', 'grate', 'grave', 'gravy', 'graze', 'great', 'greed', 'green', 'greet',
  'grief', 'grill', 'grime', 'grimy', 'grind', 'gripe', 'groan', 'groin', 'groom', 'grope',
  'gross', 'group', 'grout', 'grove', 'growl', 'grown', 'gruel', 'gruff', 'grunt', 'guard',
  'guava', 'guess', 'guest', 'guide', 'guild', 'guile', 'guilt', 'guise', 'gulch', 'gully',
  'gumbo', 'gummy', 'guppy', 'gusto', 'gusty', 'gypsy', 'habit', 'hairy', 'halve', 'handy',
  'happy', 'hardy', 'harem', 'harpy', 'harry', 'harsh', 'haste', 'hasty', 'hatch', 'hater',
  'haunt', 'haute', 'haven', 'havoc', 'hazel', 'heady', 'heard', 'heart', 'heath', 'heave',
  'heavy', 'hedge', 'hefty', 'heist', 'helix', 'hello', 'hence', 'heron', 'hilly', 'hinge',
  'hippo', 'hippy', 'hitch', 'hoard', 'hobby', 'hoist', 'holly', 'homer', 'honey', 'honor',
  'horde', 'horny', 'horse', 'hotel', 'hotly', 'hound', 'house', 'hovel', 'hover', 'howdy',
  'human', 'humid', 'humor', 'humph', 'humus', 'hunch', 'hunky', 'hurry', 'husky', 'hussy',
  'hutch', 'hydro', 'hyena', 'hymen', 'hyper', 'icily', 'icing', 'ideal', 'idiom', 'idiot',
  'idler', 'idyll', 'igloo', 'iliac', 'image', 'imbue', 'impel', 'imply', 'inane', 'inbox',
  'incur', 'index', 'inept', 'inert', 'infer', 'ingot', 'inlay', 'inlet', 'inner', 'input',
  'inter', 'intro', 'ionic', 'irate', 'irony', 'islet', 'issue', 'itchy', 'ivory', 'jaunt',
  'jazzy', 'jelly', 'jerky', 'jetty', 'jewel', 'jiffy', 'joint', 'joist', 'joker', 'jolly',
  'joust', 'judge', 'juice', 'juicy', 'jumbo', 'jumpy', 'junta', 'junto', 'juror', 'kappa',
  'karma', 'kayak', 'kebab', 'khaki', 'kinky', 'kiosk', 'kitty', 'knack', 'knave', 'knead',
  'kneed', 'kneel', 'knelt', 'knife', 'knock', 'knoll', 'known', 'koala', 'krill', 'label',
  'labor', 'laden', 'ladle', 'lager', 'lance', 'lanky', 'lapel', 'lapse', 'large', 'larva',
  'lasso', 'latch', 'later', 'lathe', 'latte', 'laugh', 'layer', 'leach', 'leafy', 'leaky',
  'leant', 'leapt', 'learn', 'lease', 'leash', 'least', 'leave', 'ledge', 'leech', 'leery',
  'lefty', 'legal', 'leggy', 'lemon', 'lemur', 'leper', 'level', 'lever', 'libel', 'liege',
  'light', 'liken', 'lilac', 'limbo', 'limit', 'linen', 'liner', 'lingo', 'lipid', 'lithe',
  'liver', 'livid', 'llama', 'loamy', 'loath', 'lobby', 'local', 'locus', 'lodge', 'lofty',
  'logic', 'login', 'loopy', 'loose', 'lorry', 'loser', 'louse', 'lousy', 'lover', 'lower',
  'lowly', 'loyal', 'lucid', 'lucky', 'lumen', 'lumpy', 'lunar', 'lunch', 'lunge', 'lupus',
  'lurch', 'lurid', 'lusty', 'lying', 'lymph', 'lynch', 'lyric', 'macaw', 'macho', 'macro',
  'madam', 'madly', 'mafia', 'magic', 'magma', 'maize', 'major', 'maker', 'mambo', 'mamma',
  'mammy', 'manga', 'mange', 'mango', 'mangy', 'mania', 'manic', 'manly', 'manor', 'maple',
  'march', 'marry', 'marsh', 'mason', 'masse', 'match', 'matey', 'mauve', 'maxim', 'maybe',
  'mayor', 'mealy', 'meant', 'meaty', 'mecca', 'medal', 'media', 'medic', 'melee', 'melon',
  'mercy', 'merge', 'merit', 'merry', 'metal', 'meter', 'metro', 'micro', 'midge', 'midst',
  'might', 'milky', 'mimic', 'mince', 'miner', 'minim', 'minor', 'minty', 'minus', 'mirth',
  'miser', 'missy', 'mocha', 'modal', 'model', 'modem', 'mogul', 'moist', 'molar', 'moldy',
  'money', 'month', 'moody', 'moose', 'moral', 'moron', 'morph', 'mossy', 'motel', 'motif',
  'motor', 'motto', 'moult', 'mound', 'mount', 'mourn', 'mouse', 'mouth', 'mover', 'movie',
  'mower', 'mucky', 'mucus', 'muddy', 'mulch', 'mummy', 'munch', 'mural', 'murky', 'mushy',
  'music', 'musky', 'musty', 'myrrh', 'nadir', 'naive', 'nanny', 'nasal', 'nasty', 'natal',
  'naval', 'navel', 'needy', 'neigh', 'nerdy', 'nerve', 'never', 'newer', 'newly', 'nicer',
  'niche', 'niece', 'night', 'ninja', 'ninny', 'ninth', 'noble', 'nobly', 'noise', 'noisy',
  'nomad', 'noose', 'north', 'nosey', 'notch', 'novel', 'nudge', 'nurse', 'nutty', 'nylon',
  'nymph', 'oaken', 'obese', 'occur', 'ocean', 'octal', 'octet', 'odder', 'oddly', 'offal',
  'offer', 'often', 'olden', 'older', 'olive', 'ombre', 'omega', 'onion', 'onset', 'opera',
  'opine', 'opium', 'optic', 'orbit', 'order', 'organ', 'other', 'otter', 'ought', 'ounce',
  'outdo', 'outer', 'outgo', 'ovary', 'ovate', 'overt', 'ovine', 'ovoid', 'owing', 'owner',
  'oxide', 'ozone', 'paddy', 'pagan', 'paint', 'paler', 'palsy', 'panel', 'panic', 'pansy',
  'papal', 'paper', 'parer', 'parka', 'parry', 'parse', 'party', 'pasta', 'paste', 'pasty',
  'patch', 'patio', 'patsy', 'patty', 'pause', 'payee', 'payer', 'peace', 'peach', 'pearl',
  'pecan', 'pedal', 'penal', 'pence', 'penne', 'penny', 'perch', 'peril', 'perky', 'pesky',
  'pesto', 'petal', 'petty', 'phase', 'phone', 'phony', 'photo', 'piano', 'picky', 'piece',
  'piety', 'piggy', 'pilot', 'pinch', 'piney', 'pinky', 'pinto', 'piper', 'pique', 'pitch',
  'pithy', 'pivot', 'pixel', 'pixie', 'pizza', 'place', 'plaid', 'plain', 'plait', 'plane',
  'plank', 'plant', 'plate', 'plaza', 'plead', 'pleat', 'plied', 'plier', 'pluck', 'plumb',
  'plume', 'plump', 'plunk', 'plush', 'poesy', 'point', 'poise', 'poker', 'polar', 'polka',
  'polyp', 'pooch', 'poppy', 'porch', 'poser', 'posit', 'posse', 'pouch', 'pound', 'pouty',
  'power', 'prank', 'prawn', 'preen', 'press', 'price', 'prick', 'pride', 'pried', 'prime',
  'primo', 'print', 'prior', 'prism', 'privy', 'prize', 'probe', 'prone', 'prong', 'proof',
  'prose', 'proud', 'prove', 'prowl', 'proxy', 'prude', 'prune', 'psalm', 'pubic', 'pudgy',
  'puffy', 'pulpy', 'pulse', 'punch', 'pupal', 'pupil', 'puppy', 'puree', 'purer', 'purge',
  'purse', 'pushy', 'putty', 'pygmy', 'quack', 'quail', 'quake', 'qualm', 'quark', 'quart',
  'quash', 'quasi', 'queen', 'queer', 'quell', 'query', 'quest', 'queue', 'quick', 'quiet',
  'quill', 'quilt', 'quirk', 'quite', 'quota', 'quote', 'quoth', 'rabbi', 'rabid', 'racer',
  'radar', 'radii', 'radio', 'rainy', 'raise', 'rajah', 'rally', 'ralph', 'ramen', 'ranch',
  'randy', 'range', 'rapid', 'rarer', 'raspy', 'ratio', 'ratty', 'raven', 'rayon', 'razor',
  'reach', 'react', 'ready', 'realm', 'rearm', 'rebar', 'rebel', 'rebus', 'rebut', 'recap',
  'recur', 'recut', 'reedy', 'refer', 'refit', 'regal', 'rehab', 'reign', 'relax', 'relay',
  'relic', 'remit', 'renal', 'renew', 'repay', 'repel', 'reply', 'rerun', 'reset', 'resin',
  'retch', 'retro', 'retry', 'reuse', 'revel', 'revue', 'rhino', 'rhyme', 'rider', 'ridge',
  'rifle', 'right', 'rigid', 'rigor', 'rinse', 'ripen', 'riper', 'risen', 'riser', 'risky',
  'rival', 'river', 'rivet', 'roach', 'roast', 'robin', 'robot', 'rocky', 'rodeo', 'roger',
  'rogue', 'roomy', 'roost', 'rotor', 'rouge', 'rough', 'round', 'rouse', 'route', 'rover',
  'rowdy', 'rower', 'royal', 'ruddy', 'ruder', 'rugby', 'ruler', 'rumba', 'rumor', 'rupee',
  'rural', 'rusty', 'sadly', 'safer', 'saint', 'salad', 'sally', 'salon', 'salsa', 'salty',
  'salve', 'salvo', 'sandy', 'saner', 'sappy', 'sassy', 'satin', 'satyr', 'sauce', 'saucy',
  'sauna', 'saute', 'savor', 'savoy', 'savvy', 'scald', 'scale', 'scalp', 'scaly', 'scamp',
  'scant', 'scare', 'scarf', 'scary', 'scene', 'scent', 'scion', 'scoff', 'scold', 'scone',
  'scoop', 'scope', 'score', 'scorn', 'scour', 'scout', 'scowl', 'scram', 'scrap', 'scree',
  'screw', 'scrub', 'scrum', 'scuba', 'sedan', 'seedy', 'segue', 'seize', 'semen', 'sense',
  'sepia', 'serif', 'serum', 'serve', 'setup', 'seven', 'sever', 'sewer', 'shack', 'shade',
  'shady', 'shaft', 'shake', 'shaky', 'shale', 'shall', 'shalt', 'shame', 'shank', 'shape',
  'shard', 'share', 'shark', 'sharp', 'shave', 'shawl', 'shear', 'sheen', 'sheep', 'sheer',
  'sheet', 'sheik', 'shelf', 'shell', 'shied', 'shift', 'shine', 'shiny', 'shire', 'shirk',
  'shirt', 'shoal', 'shock', 'shone', 'shook', 'shoot', 'shore', 'shorn', 'short', 'shout',
  'shove', 'shown', 'showy', 'shrew', 'shrub', 'shrug', 'shuck', 'shunt', 'shush', 'shyly',
  'siege', 'sieve', 'sight', 'sigma', 'silky', 'silly', 'since', 'sinew', 'singe', 'siren',
  'sissy', 'sixth', 'sixty', 'skate', 'skier', 'skiff', 'skill', 'skimp', 'skirt', 'skulk',
  'skull', 'skunk', 'slack', 'slain', 'slang', 'slant', 'slash', 'slate', 'slave', 'sleek',
  'sleep', 'sleet', 'slept', 'slice', 'slick', 'slide', 'slime', 'slimy', 'sling', 'slink',
  'sloop', 'slope', 'slosh', 'sloth', 'slump', 'slung', 'slunk', 'slurp', 'slush', 'slyly',
  'smack', 'small', 'smart', 'smash', 'smear', 'smell', 'smelt', 'smile', 'smirk', 'smite',
  'smith', 'smock', 'smoke', 'smoky', 'smote', 'snack', 'snail', 'snake', 'snaky', 'snare',
  'snarl', 'sneak', 'sneer', 'snide', 'sniff', 'snipe', 'snoop', 'snore', 'snort', 'snout',
  'snowy', 'snuck', 'snuff', 'soapy', 'sober', 'soggy', 'solar', 'solid', 'solve', 'sonar',
  'sonic', 'sooth', 'sooty', 'sorry', 'sound', 'south', 'sower', 'space', 'spade', 'spank',
  'spare', 'spark', 'spasm', 'spawn', 'speak', 'spear', 'speck', 'speed', 'spell', 'spelt',
  'spend', 'spent', 'sperm', 'spice', 'spicy', 'spied', 'spiel', 'spike', 'spiky', 'spill',
  'spilt', 'spine', 'spiny', 'spire', 'spite', 'splat', 'split', 'spoil', 'spoke', 'spoof',
  'spook', 'spool', 'spoon', 'spore', 'sport', 'spout', 'spray', 'spree', 'sprig', 'spunk',
  'spurn', 'spurt', 'squad', 'squat', 'squib', 'stack', 'staff', 'stage', 'staid', 'stain',
  'stair', 'stake', 'stale', 'stalk', 'stall', 'stamp', 'stand', 'stank', 'stare', 'stark',
  'start', 'stash', 'state', 'stave', 'stead', 'steak', 'steal', 'steam', 'steed', 'steel',
  'steep', 'steer', 'stein', 'stern', 'stick', 'stiff', 'still', 'stilt', 'sting', 'stink',
  'stint', 'stock', 'stoic', 'stoke', 'stole', 'stomp', 'stone', 'stony', 'stood', 'stool',
  'stoop', 'store', 'stork', 'storm', 'story', 'stout', 'stove', 'strap', 'straw', 'stray',
  'strip', 'strut', 'stuck', 'study', 'stuff', 'stump', 'stung', 'stunk', 'stunt', 'style',
  'suave', 'sugar', 'suing', 'suite', 'sulky', 'sully', 'sumac', 'sunny', 'super', 'surer',
  'surge', 'surly', 'sushi', 'swami', 'swamp', 'swarm', 'swash', 'swath', 'swear', 'sweat',
  'sweep', 'sweet', 'swell', 'swept', 'swift', 'swill', 'swine', 'swing', 'swirl', 'swish',
  'swoon', 'swoop', 'sword', 'swore', 'sworn', 'swung', 'synod', 'syrup', 'tabby', 'table',
  'taboo', 'tacit', 'tacky', 'taffy', 'taint', 'taken', 'taker', 'tally', 'talon', 'tamer',
  'tango', 'tangy', 'taper', 'tapir', 'tardy', 'tarot', 'taste', 'tasty', 'tatty', 'taunt',
  'tawny', 'teach', 'teary', 'tease', 'teddy', 'teeth', 'tempo', 'tenet', 'tenor', 'tense',
  'tenth', 'tepee', 'tepid', 'terra', 'terse', 'testy', 'thank', 'theft', 'their', 'theme',
  'there', 'these', 'theta', 'thick', 'thief', 'thigh', 'thing', 'think', 'third', 'thong',
  'thorn', 'those', 'three', 'threw', 'throb', 'throw', 'thrum', 'thumb', 'thump', 'thyme',
  'tiara', 'tibia', 'tidal', 'tiger', 'tight', 'tilde', 'timer', 'timid', 'tipsy', 'titan',
  'tithe', 'title', 'toast', 'today', 'toddy', 'token', 'tonal', 'tonga', 'tonic', 'tooth',
  'topaz', 'topic', 'torch', 'torso', 'torus', 'total', 'totem', 'touch', 'tough', 'towel',
  'tower', 'toxic', 'toxin', 'trace', 'track', 'tract', 'trade', 'trail', 'train', 'trait',
  'tramp', 'trash', 'trawl', 'tread', 'treat', 'trend', 'triad', 'trial', 'tribe', 'trice',
  'trick', 'tried', 'tripe', 'trite', 'troll', 'troop', 'trope', 'trout', 'trove', 'truce',
  'truck', 'truer', 'truly', 'trump', 'trunk', 'truss', 'trust', 'truth', 'tryst', 'tubal',
  'tuber', 'tulip', 'tulle', 'tumor', 'tunic', 'turbo', 'tutor', 'twang', 'tweak', 'tweed',
  'tweet', 'twice', 'twine', 'twirl', 'twist', 'twixt', 'tying', 'udder', 'ulcer', 'ultra',
  'umbra', 'uncle', 'uncut', 'under', 'undid', 'undue', 'unfed', 'unfit', 'unify', 'union',
  'unite', 'unity', 'unlit', 'unmet', 'unset', 'untie', 'until', 'unwed', 'unzip', 'upper',
  'upset', 'urban', 'urine', 'usage', 'usher', 'using', 'usual', 'usurp', 'utile', 'utter',
  'vague', 'valet', 'valid', 'valor', 'value', 'valve', 'vapid', 'vapor', 'vault', 'vaunt',
  'vegan', 'venom', 'venue', 'verge', 'verse', 'verso', 'verve', 'vicar', 'video', 'vigil',
  'vigor', 'villa', 'vinyl', 'viola', 'viper', 'viral', 'virus', 'visit', 'visor', 'vista',
  'vital', 'vivid', 'vixen', 'vocal', 'vodka', 'vogue', 'voice', 'voila', 'vomit', 'voter',
  'vouch', 'vowel', 'vying', 'wacky', 'wafer', 'wager', 'wagon', 'waist', 'waive', 'waltz',
  'warty', 'waste', 'watch', 'water', 'waver', 'waxen', 'weary', 'weave', 'wedge', 'weedy',
  'weigh', 'weird', 'welch', 'welsh', 'wench', 'whack', 'whale', 'wharf', 'wheat', 'wheel',
  'whelp', 'where', 'which', 'whiff', 'while', 'whine', 'whiny', 'whirl', 'whisk', 'white',
  'whole', 'whoop', 'whose', 'widen', 'wider', 'widow', 'width', 'wield', 'wight', 'willy',
  'wimpy', 'wince', 'winch', 'windy', 'wiser', 'wispy', 'witch', 'witty', 'woken', 'woman',
  'women', 'woody', 'wooer', 'wooly', 'woozy', 'wordy', 'world', 'worry', 'worse', 'worst',
  'worth', 'would', 'wound', 'woven', 'wrack', 'wrath', 'wreak', 'wreck', 'wrest', 'wring',
  'wrist', 'write', 'wrong', 'wrote', 'wrung', 'wryly', 'yacht', 'yearn', 'yeast', 'yield',
  'young', 'youth', 'zebra', 'zesty', 'zonal',
];

const COLORS = {
  bg: '#0c1526',
  empty: '#172339',
  gray: '#394962',
  yellow: '#ffd063',
  green: '#5cdea3',
  keyUnused: '#c4d3e8',
};

const KEYBOARD = ['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];
const STATE_PRIORITY = { empty: 0, gray: 1, yellow: 2, green: 3 };

function init(db) {
  economy.init(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS wordle_games (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      day_key TEXT NOT NULL,
      answer TEXT NOT NULL,
      guesses TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'playing',
      rewarded INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(guild_id, user_id, mode)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS wordle_stats (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      played INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      streak INTEGER NOT NULL DEFAULT 0,
      max_streak INTEGER NOT NULL DEFAULT 0,
      dist TEXT NOT NULL DEFAULT '[0,0,0,0,0,0]',
      last_daily_day TEXT,
      practice_played INTEGER NOT NULL DEFAULT 0,
      practice_wins INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(guild_id, user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS wordle_daily_words (
      guild_id TEXT NOT NULL,
      day_key TEXT NOT NULL,
      answer TEXT NOT NULL,
      PRIMARY KEY(guild_id, day_key)
    ) STRICT;
  `);
  const cols = new Set(db.prepare('PRAGMA table_info(wordle_stats)').all().map((c) => c.name));
  if (!cols.has('last_daily_day')) db.exec('ALTER TABLE wordle_stats ADD COLUMN last_daily_day TEXT');
  if (!cols.has('practice_played')) db.exec('ALTER TABLE wordle_stats ADD COLUMN practice_played INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('practice_wins')) db.exec('ALTER TABLE wordle_stats ADD COLUMN practice_wins INTEGER NOT NULL DEFAULT 0');
}

function dayNumber(date = new Date()) {
  return Math.floor(date.getTime() / 86_400_000);
}

function dailyWordFor(date = new Date(), db = null, guildId = null) {
  const day = dayNumber(date);
  const dayKey = new Date(day * 86_400_000).toISOString().slice(0, 10);
  let word;
  if (db && guildId) {
    const existing = db.prepare('SELECT answer FROM wordle_daily_words WHERE guild_id=? AND day_key=?').get(guildId, dayKey);
    if (existing) {
      word = existing.answer;
    } else {
      const candidate = TARGETS[randomInt(TARGETS.length)];
      db.prepare('INSERT OR IGNORE INTO wordle_daily_words(guild_id,day_key,answer) VALUES(?,?,?)').run(guildId, dayKey, candidate);
      word = db.prepare('SELECT answer FROM wordle_daily_words WHERE guild_id=? AND day_key=?').get(guildId, dayKey).answer;
    }
  } else {
    const hash = createHash('sha256').update(`zetacord-wordle:${day}`).digest().readUInt32BE(0);
    word = TARGETS[hash % TARGETS.length];
  }
  return { day, dayKey, word, next: (day + 1) * 86_400 };
}

function scoreGuess(guess, answer) {
  const g = guess.toLowerCase();
  const a = answer.toLowerCase();
  const result = new Array(5).fill('gray');
  const counts = {};
  for (let i = 0; i < 5; i++) {
    if (g[i] === a[i]) result[i] = 'green';
    else counts[a[i]] = (counts[a[i]] || 0) + 1;
  }
  for (let i = 0; i < 5; i++) {
    if (result[i] === 'green') continue;
    if (counts[g[i]] > 0) {
      result[i] = 'yellow';
      counts[g[i]] -= 1;
    }
  }
  return result;
}

function emojiGrid(guesses, answer) {
  const map = { green: '🟩', yellow: '🟨', gray: '⬛' };
  return guesses.map((g) => scoreGuess(g, answer).map((s) => map[s]).join('')).join('\n');
}

function tile(ctx, x, y, width, height, state, letter, active = false) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, height > 40 ? 10 : 7);
  ctx.fillStyle = COLORS[state];
  ctx.fill();
  ctx.strokeStyle = active ? '#83bafe' : state === 'empty' ? '#364962' : '#ffffff33';
  ctx.lineWidth = active ? 2 : 1;
  ctx.stroke();
  if (!letter) return;
  ctx.fillStyle = state === 'gray' ? '#ffffff' : '#0c192a';
  ctx.font = height > 40 ? 'bold 31px sans-serif' : 'bold 18px sans-serif';
  ctx.fillText(letter, x + width / 2, y + height / 2 + 1);
}

// Empty boards are identical for every player, independent of the answer.
// Cache two titles for daily and practice. Never retain a player's guesses.
const openings = new Map();
function renderBoard(guesses, answer, title = 'Zetacord Wordle') {
  const opening = !guesses.length && typeof answer === 'string' && typeof title === 'string' && title.length <= 80;
  if (opening && openings.has(title)) return Buffer.from(openings.get(title));
  const canvas = surface(460, 560);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f1f6ff';
  ctx.font = 'bold 20px sans-serif';
  ctx.fillText(title, 18, 25, 338);
  const solved = guesses.at(-1) === answer;
  ctx.fillStyle = solved ? COLORS.green : '#abc3e2';
  ctx.textAlign = 'right';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText(solved ? 'SOLVED' : `${guesses.length} / 6`, 442, 25);

  ctx.textAlign = 'center';
  const keyState = {};
  for (let row = 0; row < 6; row++) {
    const word = guesses[row] || '';
    const scores = word ? scoreGuess(word, answer) : null;
    for (let col = 0; col < 5; col++) {
      const state = scores ? scores[col] : 'empty';
      const letter = word[col]?.toUpperCase();
      tile(ctx, 83 + col * 60, 50 + row * 60, 54, 54, state, letter, !solved && row === guesses.length);
      // A duplicate gray letter must not override a stronger clue from any row.
      if (letter && STATE_PRIORITY[state] > (STATE_PRIORITY[keyState[letter]] || 0)) keyState[letter] = state;
    }
  }

  for (const [row, letters] of KEYBOARD.entries()) {
    const left = (canvas.width - (letters.length * 43 - 4)) / 2;
    for (const [col, letter] of [...letters].entries()) {
      tile(ctx, left + col * 43, 423 + row * 42, 39, 36, keyState[letter] || 'keyUnused', letter);
    }
  }
  const image = png(canvas, !opening);
  if (opening) {
    if (openings.size >= 2) openings.delete(openings.keys().next().value);
    openings.set(title, Buffer.from(image));
  }
  return image;
}

function getOrCreateGame(db, guildId, userId, mode = 'daily', now = new Date(), resetRandom = false) {
  const daily = dailyWordFor(now, db, guildId);
  const existing = db
    .prepare('SELECT * FROM wordle_games WHERE guild_id=? AND user_id=? AND mode=?')
    .get(guildId, userId, mode);

  if (mode === 'daily') {
    if (existing && existing.day_key === daily.dayKey) {
      return { ...existing, guesses: JSON.parse(existing.guesses), next: daily.next };
    }
    db.prepare(`
      INSERT INTO wordle_games(guild_id,user_id,mode,day_key,answer,guesses,status,rewarded,updated_at)
      VALUES(?,?, 'daily', ?, ?, '[]', 'playing', 0, ?)
      ON CONFLICT(guild_id,user_id,mode) DO UPDATE SET
        day_key=excluded.day_key, answer=excluded.answer, guesses='[]', status='playing', rewarded=0, updated_at=excluded.updated_at
    `).run(guildId, userId, daily.dayKey, daily.word, now.getTime());
    return { guild_id: guildId, user_id: userId, mode: 'daily', day_key: daily.dayKey, answer: daily.word, guesses: [], status: 'playing', rewarded: 0, next: daily.next };
  }

  if (existing && !resetRandom && existing.status === 'playing') {
    return { ...existing, guesses: JSON.parse(existing.guesses), next: null };
  }
  const word = TARGETS[randomInt(TARGETS.length)];
  const key = `rnd-${now.getTime().toString(36)}`;
  db.prepare(`
    INSERT INTO wordle_games(guild_id,user_id,mode,day_key,answer,guesses,status,rewarded,updated_at)
    VALUES(?, ?, 'random', ?, ?, '[]', 'playing', 0, ?)
    ON CONFLICT(guild_id,user_id,mode) DO UPDATE SET
      day_key=excluded.day_key, answer=excluded.answer, guesses='[]', status='playing', rewarded=0, updated_at=excluded.updated_at
  `).run(guildId, userId, key, word, now.getTime());
  return { guild_id: guildId, user_id: userId, mode: 'random', day_key: key, answer: word, guesses: [], status: 'playing', rewarded: 0, next: null };
}

function prevDayKeyFor(date = new Date()) {
  const prev = dayNumber(date) - 1;
  return new Date(prev * 86_400_000).toISOString().slice(0, 10);
}

function submitWord(db, guildId, userId, rawWord, mode = 'daily', now = new Date(), expectedKey = null) {
  const guess = String(rawWord || '').trim().toLowerCase();
  if (!/^[a-z]{5}$/.test(guess) || !validWord(guess)) {
    fail('Enter a valid 5-letter English word.');
  }

  return economy.transaction(db, () => {
    const daily = dailyWordFor(now, db, guildId);
    let game;
    if (expectedKey !== null) {
      const existing = db
        .prepare('SELECT * FROM wordle_games WHERE guild_id=? AND user_id=? AND mode=?')
        .get(guildId, userId, mode);
      if (!existing || existing.day_key !== expectedKey || existing.status !== 'playing') {
        fail('This Wordle board has expired or already finished. Open the current board with `/wordle play`.');
      }
      if (mode === 'daily' && existing.day_key !== daily.dayKey) {
        fail('Today’s Wordle rolled over to a new UTC day. Open the new puzzle with `/wordle play`.');
      }
      game = { ...existing, guesses: JSON.parse(existing.guesses), next: mode === 'daily' ? daily.next : null };
    } else if (mode === 'random') {
      const existing = db
        .prepare('SELECT * FROM wordle_games WHERE guild_id=? AND user_id=? AND mode=?')
        .get(guildId, userId, 'random');
      if (!existing || existing.status !== 'playing') {
        fail('Start a random practice board first with `/wordle play mode:random`.');
      }
      game = { ...existing, guesses: JSON.parse(existing.guesses), next: null };
    } else {
      game = getOrCreateGame(db, guildId, userId, mode, now, false);
    }

    if (game.status !== 'playing') {
      fail(
        mode === 'daily'
          ? `You already finished today’s Wordle (${game.status === 'won' ? 'won' : 'answer: ' + game.answer.toUpperCase()}). Next puzzle <t:${game.next}:R>, or try \`/wordle play mode:random\`.`
          : 'This random Wordle is finished. Start a new one with `/wordle play mode:random`.',
      );
    }
    if (game.guesses.includes(guess)) fail('You already guessed that word.');

    const guesses = [...game.guesses, guess];
    let status = 'playing';
    if (guess === game.answer) status = 'won';
    else if (guesses.length >= 6) status = 'lost';

    let coinsAwarded = 0;
    if (status !== 'playing') {
      const stats = db.prepare('SELECT * FROM wordle_stats WHERE guild_id=? AND user_id=?').get(guildId, userId) || {
        played: 0, wins: 0, streak: 0, max_streak: 0, dist: '[0,0,0,0,0,0]', last_daily_day: null, practice_played: 0, practice_wins: 0,
      };
      const won = status === 'won';
      if (mode === 'daily') {
        const dist = JSON.parse(stats.dist);
        if (won) dist[guesses.length - 1] += 1;
        const prevKey = prevDayKeyFor(now);
        const newStreak = won ? (stats.last_daily_day === prevKey ? stats.streak + 1 : 1) : 0;
        const newMax = Math.max(stats.max_streak, newStreak);
        db.prepare(`
          INSERT INTO wordle_stats(guild_id,user_id,played,wins,streak,max_streak,dist,last_daily_day,practice_played,practice_wins)
          VALUES(?,?,1,?,?,?,?,?,0,0)
          ON CONFLICT(guild_id,user_id) DO UPDATE SET
            played=played+1, wins=wins+excluded.wins, streak=excluded.streak,
            max_streak=excluded.max_streak, dist=excluded.dist,
            last_daily_day=excluded.last_daily_day
        `).run(guildId, userId, won ? 1 : 0, newStreak, newMax, JSON.stringify(dist), game.day_key);

        if (won && !game.rewarded) {
          const reward = 100 - (guesses.length - 1) * 10;
          db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guildId, userId);
          const bal = economy.member(db, guildId, userId).coins;
          coinsAwarded = Math.min(reward, economy.MAX - bal);
          if (coinsAwarded > 0) {
            db.prepare('UPDATE engagement_members SET coins=coins+? WHERE guild_id=? AND user_id=?').run(
              coinsAwarded,
              guildId,
              userId,
            );
          }
        }
      } else {
        db.prepare(`
          INSERT INTO wordle_stats(guild_id,user_id,played,wins,streak,max_streak,dist,last_daily_day,practice_played,practice_wins)
          VALUES(?,?,0,0,0,0,'[0,0,0,0,0,0]',NULL,1,?)
          ON CONFLICT(guild_id,user_id) DO UPDATE SET
            practice_played=practice_played+1, practice_wins=practice_wins+excluded.practice_wins
        `).run(guildId, userId, won ? 1 : 0);
      }
    }

    db.prepare('UPDATE wordle_games SET guesses=?, status=?, rewarded=?, updated_at=? WHERE guild_id=? AND user_id=? AND mode=?').run(
      JSON.stringify(guesses),
      status,
      coinsAwarded > 0 ? 1 : game.rewarded,
      now.getTime(),
      guildId,
      userId,
      mode,
    );

    return { ...game, guesses, status, coinsAwarded };
  });
}

function boardPayload(game) {
  const title = game.mode === 'daily' ? `Daily Wordle · ${game.day_key}` : 'Wordle · Practice';
  const png = renderBoard(game.guesses, game.answer, title);
  const buttons = [];
  if (game.status === 'playing') {
    buttons.push(new ButtonBuilder().setCustomId(`zeta:wordle:guess:${game.mode}:${game.day_key}`).setLabel('Guess word').setStyle(ButtonStyle.Primary));
  } else {
    buttons.push(new ButtonBuilder().setCustomId(`zeta:wordle:share:${game.mode}:${game.day_key}`).setLabel('Share grid').setStyle(ButtonStyle.Success));
    if (game.mode === 'random') {
      buttons.push(new ButtonBuilder().setCustomId(`zeta:wordle:new:random:${game.day_key}`).setLabel('New random word').setStyle(ButtonStyle.Primary));
    }
  }
  let summary;
  if (game.status === 'won') {
    summary = `Solved in **${game.guesses.length}/6**!${game.coinsAwarded ? ` (+${game.coinsAwarded} coins)` : ''}${game.next ? ` · Next daily <t:${game.next}:R>` : ''}`;
  } else if (game.status === 'lost') {
    summary = `Out of tries — the word was **${game.answer.toUpperCase()}**.${game.next ? ` Next daily <t:${game.next}:R>` : ''}`;
  } else {
    summary = `**Guess ${game.guesses.length + 1} of 6** · Enter a five-letter word.\n🟩 Right spot   🟨 Wrong spot   ⬛ No more of that letter`;
  }
  return {
    content: summary,
    files: [{
      attachment: png, name: 'wordle.png',
      description: [title, ...game.guesses.map((word) => `${word.toUpperCase()} · ${scoreGuess(word, game.answer).join(', ')}`)].join('\n'),
    }],
    components: [new ActionRowBuilder().addComponents(...buttons)],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  };
}

const data = new SlashCommandBuilder()
  .setName('wordle')
  .setDescription('Play daily or unlimited 5-letter Wordle with a visual board')
  .setDMPermission(false)
  .addSubcommand((s) =>
    s
      .setName('play')
      .setDescription('Open your Wordle board privately')
      .addStringOption((o) =>
        o
          .setName('mode')
          .setDescription('Daily shared word or unlimited practice')
          .addChoices({ name: 'Daily', value: 'daily' }, { name: 'Random practice', value: 'random' }),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('guess')
      .setDescription('Submit a 5-letter Wordle guess privately')
      .addStringOption((o) => o.setName('word').setDescription('Five-letter word').setRequired(true).setMinLength(5).setMaxLength(5))
      .addStringOption((o) =>
        o
          .setName('mode')
          .setDescription('Which board to guess on')
          .addChoices({ name: 'Daily', value: 'daily' }, { name: 'Random practice', value: 'random' }),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('share')
      .setDescription('Post your spoiler-free Wordle grid in this channel')
      .addStringOption((o) =>
        o
          .setName('mode')
          .setDescription('Which completed game to share')
          .addChoices({ name: 'Daily', value: 'daily' }, { name: 'Random practice', value: 'random' }),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('stats')
      .setDescription('Show Wordle statistics and guess distribution')
      .addUserOption((o) => o.setName('member').setDescription('Member to view')),
  );

async function shareGrid(i, db, mode, expectedKey = null) {
  const row = db
    .prepare('SELECT * FROM wordle_games WHERE guild_id=? AND user_id=? AND mode=?')
    .get(i.guildId, i.user.id, mode);
  if (!row || row.status === 'playing') fail('Finish a Wordle game before sharing your grid.');
  if (expectedKey && row.day_key !== expectedKey) fail('This Wordle result is from an earlier puzzle.');
  const guesses = JSON.parse(row.guesses);
  const stats = db.prepare('SELECT streak FROM wordle_stats WHERE guild_id=? AND user_id=?').get(i.guildId, i.user.id);
  const channel = i.channel;
  const isThread = Boolean(
    channel?.isThread?.() ||
      [ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread].includes(channel?.type),
  );
  if (!channel?.isSendable?.() || (isThread && (channel.locked || channel.archived))) {
    fail('You and Zetacord need permission to post in an active channel.');
  }
  const sendPerm = isThread ? P.SendMessagesInThreads : P.SendMessages;
  const canSend =
    channel.permissionsFor?.(i.member)?.has([P.ViewChannel, sendPerm]) &&
    channel.permissionsFor?.(i.guild.members.me)?.has([P.ViewChannel, sendPerm]);
  if (!canSend) fail('You and Zetacord need permission to post in this channel.');
  const score = row.status === 'won' ? `${guesses.length}/6` : 'X/6';
  const label = mode === 'daily' ? `Daily Wordle (${row.day_key})` : 'Wordle Practice';
  const streak = mode === 'daily' && stats?.streak > 1 ? ` · ${stats.streak}-day streak` : '';
  const grid = emojiGrid(guesses, row.answer);
  const owner = `<@${i.user.id}> · **${score}**${streak}`;
  const payload = channel.permissionsFor(i.guild.members.me).has(P.EmbedLinks)
    ? { embeds: [new EmbedBuilder()
        .setColor(row.status === 'won' ? COLORS.green : COLORS.gray)
        .setTitle(label)
        .setDescription(`${owner}\n\n${grid}`)
        .setFooter({ text: mode === 'daily' ? '/wordle play · New word at 00:00 UTC' : '/wordle play · Random practice' })] }
    : { content: `**${label}** · ${owner}\n${grid}` };
  await channel.send({ ...payload, allowedMentions: { parse: [] } });
  return i.reply({ content: 'Shared your spoiler-free Wordle grid.', flags: MessageFlags.Ephemeral });
}

async function execute(i, { db, config }) {
  const sub = i.options.getSubcommand();
  const mode = i.options.getString('mode') || 'daily';
  if (sub === 'play') {
    const game = getOrCreateGame(db, i.guildId, i.user.id, mode, i.createdAt || new Date(), false);
    return i.reply(boardPayload(game));
  }
  if (sub === 'guess') {
    const word = i.options.getString('word', true);
    const game = submitWord(db, i.guildId, i.user.id, word, mode, i.createdAt || new Date());
    return i.reply(boardPayload(game));
  }
  if (sub === 'share') return shareGrid(i, db, mode);

  const target = i.options.getUser('member') || i.user;
  const stats = db.prepare('SELECT * FROM wordle_stats WHERE guild_id=? AND user_id=?').get(i.guildId, target.id);
  if (!stats) {
    return i.reply({ content: 'No Wordle games completed yet.', flags: MessageFlags.Ephemeral });
  }
  const dist = JSON.parse(stats.dist);
  const rate = stats.played ? Math.round((stats.wins / stats.played) * 100) : 0;
  const max = Math.max(1, ...dist);
  const distribution = dist.map((n, idx) => {
    const width = n ? Math.max(1, Math.round(12 * n / max)) : 0;
    return `${idx + 1}  ${'█'.repeat(width)}${'░'.repeat(12 - width)}  ${n}`;
  });
  const embed = new EmbedBuilder()
    .setColor(config?.client?.color || '#5865F2')
    .setTitle(`Wordle stats · ${target.username}`)
    .addFields(
      { name: 'Daily wins', value: `${stats.wins} / ${stats.played}`, inline: true },
      { name: 'Win rate', value: stats.played ? `${rate}%` : '—', inline: true },
      { name: 'Streak', value: `${stats.streak} · Best ${stats.max_streak}`, inline: true },
      { name: 'Daily wins by guess', value: '```\n' + distribution.join('\n') + '\n```' },
    );
  if (stats.practice_played > 0) {
    embed.addFields({ name: 'Practice', value: `${stats.practice_wins} wins in ${stats.practice_played} games · ${Math.round(100 * stats.practice_wins / stats.practice_played)}%` });
  }
  embed.setFooter({ text: 'Daily reset at 00:00 UTC · Practice does not affect streaks' });
  return i.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

async function component(i, { db }) {
  if (typeof i.customId !== 'string' || !i.customId.startsWith('zeta:wordle:')) return false;
  const [, , action, mode = 'daily', key = null] = i.customId.split(':');
  if (!key) {
    fail('This Wordle control is out of date. Open your current board with `/wordle play`.');
  }
  if (i.isButton?.() && action === 'guess') {
    const row = db
      .prepare('SELECT day_key, status FROM wordle_games WHERE guild_id=? AND user_id=? AND mode=?')
      .get(i.guildId, i.user.id, mode);
    if (!row || row.day_key !== key || row.status !== 'playing') {
      fail('This Wordle board has expired or already finished. Open the current board with `/wordle play`.');
    }
    const modal = new ModalBuilder()
      .setCustomId(`zeta:wordle:modal:${mode}:${key}`)
      .setTitle('Wordle Guess')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('word')
            .setLabel('Enter a 5-letter word')
            .setStyle(TextInputStyle.Short)
            .setMinLength(5)
            .setMaxLength(5)
            .setRequired(true),
        ),
      );
    await i.showModal(modal);
    return true;
  }
  if (i.isModalSubmit?.() && action === 'modal') {
    const word = i.fields.getTextInputValue('word');
    const game = submitWord(db, i.guildId, i.user.id, word, mode, i.createdAt || new Date(), key);
    await i.reply(boardPayload(game));
    return true;
  }
  if (i.isButton?.() && action === 'new') {
    const row = db
      .prepare("SELECT day_key, status FROM wordle_games WHERE guild_id=? AND user_id=? AND mode='random'")
      .get(i.guildId, i.user.id);
    if (!row || row.day_key !== key || row.status === 'playing') {
      fail('This Wordle control is out of date. Open your current practice board with `/wordle play mode:random`.');
    }
    const game = getOrCreateGame(db, i.guildId, i.user.id, 'random', i.createdAt || new Date(), true);
    await i.reply(boardPayload(game));
    return true;
  }
  if (i.isButton?.() && action === 'share') {
    await shareGrid(i, db, mode, key);
    return true;
  }
  return false;
}

function startGame(i, context) {
  const game = getOrCreateGame(context.db, i.guildId, i.user.id, 'daily', i.createdAt || new Date(), false);
  return i.reply(boardPayload(game));
}

module.exports = {
  init,
  commands: [{ data, execute }],
  component,
  startGame,
  dailyWordFor,
  scoreGuess,
  emojiGrid,
  renderBoard,
  submitWord,
  TARGETS,
};
