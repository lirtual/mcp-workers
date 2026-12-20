import {Button} from './ui/button';
import {Input} from './ui/input';
import {arrayChoices,choiceLabel,collectRunInputs,fieldChoices,fieldPlaceholder,selectedArrayValues,type RunForm,type FormValues,type RunInputs} from './run-form';
interface Props{
  form:RunForm;values:FormValues;locked:boolean;busy:boolean;admissible:boolean;singleton:boolean;
  invalidField?:string;onField:(key:string,text:string)=>void;onSubmit:(inputs:RunInputs)=>void;
}
const fieldClass='min-h-11 w-full rounded-lg border border-input bg-background px-3 py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive disabled:opacity-60';
export function RunParameters(p:Props){
  if(p.form.unavailableReason)return <p role="status" className="text-sm text-destructive">{p.form.unavailableReason}</p>;
  return <form id="run-form" className="space-y-4" onSubmit={e=>{e.preventDefault();if(!p.busy&&p.admissible)p.onSubmit(collectRunInputs(p.form,p.values));}}>
    {p.form.fields.map(({key,shape})=>{
      const id='input-'+key,label=shape.description?.trim()||key;
      if(shape.const===true)return <div key={key} className="text-sm">{label}{shape.required?' *':''} <span>True</span></div>;
      const common={id,value:p.values[key]?.text??'',disabled:p.locked||p.busy,'aria-invalid':p.invalidField===key||undefined, onChange:(e:React.ChangeEvent<HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement>)=>p.onField(key,e.target.value)};
      const options=arrayChoices(shape);
      if(options){
        const selected=selectedArrayValues(p.values[key]);
        return <fieldset key={key} id={id} tabIndex={-1} disabled={common.disabled} aria-invalid={common['aria-invalid']} className="space-y-1.5 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <legend className="text-sm font-medium">{label}{(shape.required||Number(shape.minItems)>0)?' *':''}</legend>
          <div className="flex flex-wrap gap-x-2">
            {options.map(value=><label key={value} className="flex min-h-11 items-center gap-2 rounded-lg px-2 text-sm">
              <input type="checkbox" value={value} checked={selected.includes(value)} className="size-4 accent-primary"
                onChange={e=>p.onField(key,JSON.stringify(e.target.checked?[...selected,value]:selected.filter(item=>item!==value)))}/>
              <span>{choiceLabel(value)}</span>
            </label>)}
          </div>
        </fieldset>;
      }
      const placeholder=fieldPlaceholder(shape);
      return <div key={key} className="space-y-1.5">
        <label htmlFor={id} className="block text-sm font-medium">{label}{shape.required?' *':''}</label>
        {Array.isArray(shape.enum)||shape.type==='boolean'?
          <select {...common} required={shape.required} className={fieldClass}>{fieldChoices(shape).map(choice=><option key={choice.value} value={choice.value}>{choice.label}</option>)}</select>:
          shape.type==='array'||(shape.type==='string'&&typeof shape.default==='string'&&shape.default.includes('\n'))?
          <textarea {...common} rows={4} spellCheck={false} placeholder={placeholder} required={shape.required&&(shape.type==='array'?Number(shape.minItems)>0:Number(shape.minLength)>0)} className={fieldClass}/>:
          shape.type==='integer'||shape.type==='number'?
          <Input {...common} className="min-h-11" type="number" step={shape.type==='integer'?'1':'any'} min={shape.minimum} max={shape.maximum} placeholder={placeholder} required={shape.required}/>:
          <Input {...common} className="min-h-11" type={shape.format==='date'?'date':'text'} minLength={shape.minLength} maxLength={shape.maxLength} placeholder={placeholder} required={shape.required&&(shape.format==='date'||Number(shape.minLength)>0)}/>}
      </div>;
    })}
    <Button id="run-submit" className="min-h-11 w-full" type="submit" disabled={p.busy||!p.admissible}>{p.singleton?'Start':'Run'}</Button>
  </form>;
}
